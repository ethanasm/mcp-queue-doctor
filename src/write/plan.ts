import { randomBytes } from 'node:crypto';

import type {
  JobAction,
  JobRow,
  PlannedJob,
  SqlExecutor,
  SupportedCapability,
  WriteBackend,
  WritePlan,
  WriteTarget,
} from './types.js';

const EXCERPT_CHARS = 200;

export function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS - 1)}…` : flat;
}

/** The plan no longer matches the database. Nothing was changed. */
export class PlanDriftError extends Error {
  readonly details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown>) {
    super(message);
    this.name = 'PlanDriftError';
    this.details = details;
  }
}

/** Caller input that cannot be planned at all, e.g. a malformed job id. */
export class InvalidWriteRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidWriteRequestError';
  }
}

export function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()))].filter((id) => id !== '');
}

interface Judged {
  readonly willChange: PlannedJob[];
  readonly willSkip: PlannedJob[];
  readonly notFound: string[];
}

function judgeAll(
  backend: WriteBackend,
  action: JobAction,
  queue: string,
  requested: readonly string[],
  rows: readonly JobRow[],
): Judged {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const willChange: PlannedJob[] = [];
  const willSkip: PlannedJob[] = [];
  const notFound: string[] = [];

  for (const id of requested) {
    const row = byId.get(id);
    if (row === undefined) {
      notFound.push(id);
      continue;
    }
    if (row.queue !== queue) {
      // The queue is part of what the human confirms. A job id from another
      // queue is never swept along, even if it would otherwise be eligible.
      willSkip.push({ ...row, eligible: false, reason: `belongs to queue '${row.queue}', not '${queue}'` });
      continue;
    }
    const verdict = backend.judge(action, row);
    if (verdict.eligible) willChange.push({ ...row, eligible: true, reason: null });
    else willSkip.push({ ...row, eligible: false, reason: verdict.reason });
  }

  return { willChange, willSkip, notFound };
}

function describe(
  action: JobAction,
  backend: WriteBackend,
  target: WriteTarget,
  queue: string,
  judged: Judged,
): string {
  const verb = action === 'retry' ? 'Retry' : 'Cancel';
  const where = `${target.database} on ${target.host}:${target.port} (schema ${target.schema}, ${backend.name})`;
  const parts = [
    judged.willChange.length === 0
      ? `Nothing to ${action}: none of the requested jobs in queue '${queue}' is eligible.`
      : `${verb} ${judged.willChange.length} job${judged.willChange.length === 1 ? '' : 's'} in queue '${queue}' ` +
        `on ${where}: ${judged.willChange.map((job) => job.id).join(', ')}.`,
  ];
  if (judged.willSkip.length > 0) parts.push(`${judged.willSkip.length} requested job(s) will be left alone.`);
  if (judged.notFound.length > 0) parts.push(`${judged.notFound.length} requested id(s) were not found.`);
  parts.push('No other job is touched.');
  return parts.join(' ');
}

/**
 * Build the plan a human confirms. Reads only: through the backend's
 * read-only view of the write connection, so the preview describes the very
 * database the write would land in.
 */
export async function buildPlan(args: {
  backend: WriteBackend;
  capability: SupportedCapability;
  reader: SqlExecutor;
  target: Omit<WriteTarget, 'schema'>;
  action: JobAction;
  queue: string;
  jobIds: readonly string[];
}): Promise<WritePlan> {
  const { backend, capability, reader, action, queue } = args;
  const requestedIds = dedupe(args.jobIds);
  const invalid = requestedIds.filter((id) => !backend.isValidJobId(id));
  if (invalid.length > 0) {
    throw new InvalidWriteRequestError(
      `Not ${backend.name} job id(s): ${invalid.join(', ')}. Nothing was planned or changed.`,
    );
  }

  const rows = await backend.loadJobs(reader, requestedIds, false);
  const judged = judgeAll(backend, action, queue, requestedIds, rows);
  const target: WriteTarget = { ...args.target, schema: backend.schema };

  return {
    action,
    backend: backend.name,
    target,
    queue,
    requestedIds,
    willChange: judged.willChange,
    willSkip: judged.willSkip,
    notFound: judged.notFound,
    expectedChanges: judged.willChange.length,
    effect: capability.effect,
    warnings: backend.warnings(action, judged.willChange),
    summary: describe(action, backend, target, queue, judged),
  };
}

/**
 * Apply a confirmed plan, or nothing.
 *
 * Runs inside the caller's read-write transaction. The planned rows are
 * locked and judged again; if the set that would change is not exactly the
 * set the human confirmed, this throws and the transaction rolls back. After
 * the write, the changed ids must equal the plan's, or it throws again. So the
 * database can never end up with more or different changes than were shown.
 */
export async function executePlan(
  backend: WriteBackend,
  sql: SqlExecutor,
  plan: WritePlan,
): Promise<string[]> {
  const planned = plan.willChange.map((job) => job.id);
  if (planned.length === 0) return [];

  const rows = await backend.loadJobs(sql, planned, true);
  const now = judgeAll(backend, plan.action, plan.queue, planned, rows);
  const nowIds = now.willChange.map((job) => job.id);

  if (!sameSet(planned, nowIds)) {
    throw new PlanDriftError(
      'The jobs changed after the preview was made, so nothing was written. Preview again and confirm the new plan.',
      {
        planned,
        stillEligible: nowIds,
        noLongerEligible: now.willSkip.map((job) => ({ id: job.id, state: job.state, reason: job.reason })),
        gone: now.notFound,
      },
    );
  }

  const changed = await backend.apply(sql, plan.action, plan.queue, planned);
  if (!sameSet(planned, changed)) {
    throw new PlanDriftError(
      `Expected to change ${planned.length} job(s) but the write touched ${changed.length}. Rolled back; nothing was written.`,
      { planned, changed },
    );
  }
  return changed;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

/**
 * What a token was issued for. A `preview` token goes back to the caller as
 * `confirmationToken`; an `elicitation` token is the `requestState` of a
 * 2026-07-28 elicitation round and is only honoured together with the user's
 * answer. Keeping them apart stops a client from replaying the round's state
 * as a confirmationToken and skipping the question.
 */
export type TokenPurpose = 'preview' | 'elicitation';

interface StoredPlan {
  readonly plan: WritePlan;
  readonly expiresAt: number;
  readonly purpose: TokenPurpose;
}

export type RedeemResult =
  | { ok: true; plan: WritePlan }
  | { ok: false; reason: 'unknown' | 'expired' | 'mismatch'; message: string };

/**
 * Single-use confirmation tokens for clients without elicitation.
 *
 * A token is 128 random bits mapped, in this process's memory only, to the
 * exact plan it previewed. It cannot be forged, it is deleted the moment it is
 * redeemed, it expires, and it does not survive a restart. Redeeming it with
 * different arguments than it was issued for consumes it and fails, so a token
 * can only ever execute the plan that was shown.
 */
export class ConfirmationStore {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #plans = new Map<string, StoredPlan>();
  static readonly MAX_OUTSTANDING = 100;

  constructor(ttlSeconds: number, now: () => number = Date.now) {
    this.#ttlMs = ttlSeconds * 1000;
    this.#now = now;
  }

  issue(plan: WritePlan, purpose: TokenPurpose = 'preview'): { token: string; expiresAt: string } {
    this.#prune();
    if (this.#plans.size >= ConfirmationStore.MAX_OUTSTANDING) {
      // Evict the oldest. An agent issuing previews in a loop should not grow
      // this without bound.
      const oldest = this.#plans.keys().next().value;
      if (oldest !== undefined) this.#plans.delete(oldest);
    }
    const token = randomBytes(16).toString('hex');
    const expiresAt = this.#now() + this.#ttlMs;
    this.#plans.set(token, { plan, expiresAt, purpose });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  redeem(
    token: string,
    request: { action: JobAction; queue: string; jobIds: readonly string[] },
    purpose: TokenPurpose = 'preview',
  ): RedeemResult {
    const stored = this.#plans.get(token);
    // Single use, whatever happens next.
    this.#plans.delete(token);
    if (stored === undefined) {
      return {
        ok: false,
        reason: 'unknown',
        message: 'Unknown or already used confirmation token. Call again without a token for a fresh preview.',
      };
    }
    if (stored.purpose !== purpose) {
      return {
        ok: false,
        reason: 'mismatch',
        message:
          'This token was issued for a different confirmation step. It has been discarded; ' +
          'call again without a token for a fresh preview.',
      };
    }
    if (this.#now() > stored.expiresAt) {
      return {
        ok: false,
        reason: 'expired',
        message: 'Confirmation token expired. Call again without a token for a fresh preview.',
      };
    }
    const plan = stored.plan;
    if (
      plan.action !== request.action ||
      plan.queue !== request.queue ||
      !sameSet(plan.requestedIds, dedupe(request.jobIds))
    ) {
      return {
        ok: false,
        reason: 'mismatch',
        message:
          'This token was issued for a different action, queue or set of job ids. It has been discarded; ' +
          'preview the change you actually intend.',
      };
    }
    return { ok: true, plan };
  }

  get size(): number {
    return this.#plans.size;
  }

  #prune(): void {
    const now = this.#now();
    for (const [token, stored] of this.#plans) {
      if (now > stored.expiresAt) this.#plans.delete(token);
    }
  }
}
