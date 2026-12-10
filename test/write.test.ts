import { Client, withInputRequired } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ConfigError, loadConfig, type QueueDoctorConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { NullLogProvider } from '../src/logs/types.js';
import type { QueueAdapter } from '../src/queue/types.js';
import { buildServer } from '../src/server.js';
import { loadWriteConfig, type WriteConfig } from '../src/write/config.js';
import { WriteDb, type WriteClient, type WritePool } from '../src/write/db.js';
import type { WriteToolDeps } from '../src/write/index.js';
import {
  buildPlan,
  ConfirmationStore,
  executePlan,
  InvalidWriteRequestError,
  PlanDriftError,
} from '../src/write/plan.js';
import type {
  JobAction,
  JobRow,
  SqlExecutor,
  SupportedCapability,
  WriteBackend,
  WriteCapabilities,
  WritePlan,
} from '../src/write/types.js';

const READ_URL = 'postgres://reader:pw@localhost:5432/app';
const WRITE_URL = 'postgres://writer:secret@localhost:5432/app';

function baseConfig(env: Record<string, string> = {}): QueueDoctorConfig {
  return loadConfig({ QUEUE_DOCTOR_DATABASE_URL: READ_URL, ...env });
}

describe('loadWriteConfig', () => {
  it('is off by default: no flag, no write URL, no write tools', () => {
    expect(loadWriteConfig({}, [], baseConfig())).toBeNull();
  });

  it('enables writes with the flag and a dedicated write URL', () => {
    const write = loadWriteConfig({ QUEUE_DOCTOR_WRITE_DATABASE_URL: WRITE_URL }, ['--allow-writes'], baseConfig());
    expect(write).not.toBeNull();
    expect(write?.databaseUrl).toBe(WRITE_URL);
    expect(write?.target).toEqual({ host: 'localhost', port: '5432', database: 'app', user: 'writer' });
    // The password never reaches anything that gets displayed.
    expect(JSON.stringify(write?.target)).not.toContain('secret');
  });

  it('accepts the env flag as well as the argv flag', () => {
    const write = loadWriteConfig(
      { QUEUE_DOCTOR_ALLOW_WRITES: 'true', QUEUE_DOCTOR_WRITE_DATABASE_URL: WRITE_URL },
      [],
      baseConfig(),
    );
    expect(write).not.toBeNull();
  });

  it('never falls back to the read connection string', () => {
    expect(() =>
      loadWriteConfig({ DATABASE_URL: READ_URL, QUEUE_DOCTOR_DATABASE_URL: READ_URL }, ['--allow-writes'], baseConfig()),
    ).toThrow(/QUEUE_DOCTOR_WRITE_DATABASE_URL is not set/);
  });

  it('refuses a write URL without the flag, rather than ignoring it', () => {
    expect(() =>
      loadWriteConfig({ QUEUE_DOCTOR_WRITE_DATABASE_URL: WRITE_URL }, [], baseConfig()),
    ).toThrow(/writes are not enabled/);
  });

  it('refuses writes over the HTTP SQL transport', () => {
    const http = loadConfig({
      QUEUE_DOCTOR_HTTP_SQL_URL: 'https://example.com/api/admin/sql',
      QUEUE_DOCTOR_HTTP_SQL_TOKEN: 't',
    });
    let caught: unknown;
    try {
      loadWriteConfig({ QUEUE_DOCTOR_WRITE_DATABASE_URL: WRITE_URL }, ['--allow-writes'], http);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).problems.join('\n')).toMatch(/unavailable over the HTTP SQL transport/);
  });

  it('bounds the per-call job cap', () => {
    const env = { QUEUE_DOCTOR_WRITE_DATABASE_URL: WRITE_URL, QUEUE_DOCTOR_WRITE_MAX_JOBS: '500' };
    expect(() => loadWriteConfig(env, ['--allow-writes'], baseConfig())).toThrow(/between 1 and 100/);
  });

  it('rejects a non-postgres write URL', () => {
    expect(() =>
      loadWriteConfig({ QUEUE_DOCTOR_WRITE_DATABASE_URL: 'https://x/y' }, ['--allow-writes'], baseConfig()),
    ).toThrow(/postgres:\/\//);
  });
});

/** An in-memory backend: the write path's logic, without SQL. */
class FakeBackend implements WriteBackend {
  readonly name = 'fake';
  readonly schema = 'fake';
  readonly jobs = new Map<string, JobRow>();
  applied: Array<{ action: JobAction; ids: readonly string[] }> = [];
  caps: WriteCapabilities = {
    retry: { supported: true, effect: 'retry effect', eligibleStates: ['failed'] },
    cancel: { supported: true, effect: 'cancel effect', eligibleStates: ['created'] },
    pause: { supported: false, reason: 'no pause here', alternatives: ['stop the workers'] },
  };
  /** Lets a test change the world between preview and execute. */
  beforeLock: (() => void) | null = null;
  /** Lets a test make the write touch a different set than planned. */
  applyOverride: ((ids: readonly string[]) => string[]) | null = null;

  add(id: string, state: string, queue = 'q'): void {
    this.jobs.set(id, { id, queue, state, attempts: 3, maxAttempts: 3, lastError: 'boom' });
  }

  capabilities(): Promise<WriteCapabilities> {
    return Promise.resolve(this.caps);
  }

  isValidJobId(id: string): boolean {
    return /^j\d+$/.test(id);
  }

  loadJobs(_sql: SqlExecutor, ids: readonly string[], lockForUpdate: boolean): Promise<JobRow[]> {
    if (lockForUpdate && this.beforeLock !== null) this.beforeLock();
    return Promise.resolve(ids.flatMap((id) => (this.jobs.has(id) ? [this.jobs.get(id)!] : [])));
  }

  judge(action: JobAction, job: JobRow): { eligible: true } | { eligible: false; reason: string } {
    const wanted = action === 'retry' ? 'failed' : 'created';
    return job.state === wanted ? { eligible: true } : { eligible: false, reason: `state is ${job.state}` };
  }

  warnings(): string[] {
    return [];
  }

  apply(_sql: SqlExecutor, action: JobAction, _queue: string, ids: readonly string[]): Promise<string[]> {
    this.applied.push({ action, ids });
    if (this.applyOverride !== null) return Promise.resolve(this.applyOverride(ids));
    for (const id of ids) {
      const job = this.jobs.get(id)!;
      this.jobs.set(id, { ...job, state: action === 'retry' ? 'retry' : 'cancelled' });
    }
    return Promise.resolve([...ids]);
  }
}

const noSql: SqlExecutor = { query: () => Promise.resolve({ rows: [] }) };
const TARGET = { host: 'localhost', port: '5432', database: 'app', user: 'writer' };
const RETRY_CAP: SupportedCapability = { supported: true, effect: 'retry effect', eligibleStates: ['failed'] };

async function plan(backend: FakeBackend, jobIds: string[], queue = 'q'): Promise<WritePlan> {
  return buildPlan({ backend, capability: RETRY_CAP, reader: noSql, target: TARGET, action: 'retry', queue, jobIds });
}

describe('buildPlan', () => {
  it('splits requested jobs into will-change, left-alone and not-found', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    backend.add('j2', 'completed');
    backend.add('j3', 'failed', 'other-queue');

    const result = await plan(backend, ['j1', 'j2', 'j3', 'j4', 'j1']);

    expect(result.requestedIds).toEqual(['j1', 'j2', 'j3', 'j4']);
    expect(result.willChange.map((job) => job.id)).toEqual(['j1']);
    expect(result.willSkip.map((job) => [job.id, job.reason])).toEqual([
      ['j2', 'state is completed'],
      ['j3', "belongs to queue 'other-queue', not 'q'"],
    ]);
    expect(result.notFound).toEqual(['j4']);
    expect(result.expectedChanges).toBe(1);
    expect(result.summary).toContain("Retry 1 job in queue 'q'");
    expect(result.summary).toContain('No other job is touched.');
    expect(backend.applied).toEqual([]);
  });

  it('rejects malformed ids before any SQL', async () => {
    const backend = new FakeBackend();
    await expect(plan(backend, ['j1', "1'; drop table x; --"])).rejects.toBeInstanceOf(InvalidWriteRequestError);
  });
});

describe('executePlan', () => {
  it('applies exactly the planned jobs', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    backend.add('j2', 'failed');
    const confirmed = await plan(backend, ['j1', 'j2']);

    expect(await executePlan(backend, noSql, confirmed)).toEqual(['j1', 'j2']);
    expect(backend.applied).toEqual([{ action: 'retry', ids: ['j1', 'j2'] }]);
  });

  it('aborts without writing when a job changed after the preview', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    backend.add('j2', 'failed');
    const confirmed = await plan(backend, ['j1', 'j2']);
    // A worker (or another operator) retried j2 in the meantime.
    backend.beforeLock = () => backend.add('j2', 'retry');

    await expect(executePlan(backend, noSql, confirmed)).rejects.toBeInstanceOf(PlanDriftError);
    expect(backend.applied).toEqual([]);
  });

  it('throws (so the transaction rolls back) when the write touched a different set', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    const confirmed = await plan(backend, ['j1']);
    backend.applyOverride = () => ['j1', 'j9'];

    await expect(executePlan(backend, noSql, confirmed)).rejects.toThrow(/Rolled back/);
  });

  it('does nothing for an empty plan', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'completed');
    const confirmed = await plan(backend, ['j1']);
    expect(await executePlan(backend, noSql, confirmed)).toEqual([]);
    expect(backend.applied).toEqual([]);
  });
});

describe('ConfirmationStore', () => {
  const samplePlan = { action: 'retry', queue: 'q', requestedIds: ['j1', 'j2'] } as unknown as WritePlan;

  it('redeems a token once, for the arguments it was issued for', () => {
    const store = new ConfirmationStore(300);
    const { token } = store.issue(samplePlan);
    expect(store.redeem(token, { action: 'retry', queue: 'q', jobIds: ['j2', 'j1'] }).ok).toBe(true);
    const again = store.redeem(token, { action: 'retry', queue: 'q', jobIds: ['j1', 'j2'] });
    expect(again).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('expires tokens', () => {
    let now = 1_000_000;
    const store = new ConfirmationStore(300, () => now);
    const { token } = store.issue(samplePlan);
    now += 301_000;
    expect(store.redeem(token, { action: 'retry', queue: 'q', jobIds: ['j1', 'j2'] })).toMatchObject({
      ok: false,
      reason: 'expired',
    });
  });

  it('consumes a token redeemed with different arguments', () => {
    const store = new ConfirmationStore(300);
    const { token } = store.issue(samplePlan);
    expect(store.redeem(token, { action: 'cancel', queue: 'q', jobIds: ['j1', 'j2'] })).toMatchObject({
      reason: 'mismatch',
    });
    expect(store.redeem(token, { action: 'retry', queue: 'q', jobIds: ['j1', 'j2'] })).toMatchObject({
      reason: 'unknown',
    });
  });

  it('issues unguessable, distinct tokens and bounds what it holds', () => {
    const store = new ConfirmationStore(300);
    const tokens = new Set<string>();
    for (let i = 0; i < 150; i++) tokens.add(store.issue(samplePlan).token);
    expect(tokens.size).toBe(150);
    for (const token of tokens) expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(store.size).toBe(ConfirmationStore.MAX_OUTSTANDING);
  });
});

/** Records the transaction envelope WriteDb issues. */
class RecordingClient implements WriteClient {
  readonly statements: string[] = [];
  query(text: string): Promise<{ rows: unknown[] }> {
    this.statements.push(text);
    return Promise.resolve({ rows: [] });
  }
  release(): void {}
}

class RecordingPool implements WritePool {
  readonly client = new RecordingClient();
  connect(): Promise<WriteClient> {
    return Promise.resolve(this.client);
  }
  end(): Promise<void> {
    return Promise.resolve();
  }
}

describe('WriteDb', () => {
  it('commits a read-write transaction when the work succeeds', async () => {
    const pool = new RecordingPool();
    const db = new WriteDb(pool, { statementTimeoutMs: 5000, maxRows: 100 });
    await db.transact(async (sql) => {
      await sql.query('update x');
    });
    expect(pool.client.statements[0]).toBe('BEGIN READ WRITE');
    expect(pool.client.statements).toContain('update x');
    expect(pool.client.statements.at(-1)).toBe('COMMIT');
    expect(pool.client.statements).not.toContain('ROLLBACK');
  });

  it('rolls back, never commits, when the work throws', async () => {
    const pool = new RecordingPool();
    const db = new WriteDb(pool, { statementTimeoutMs: 5000, maxRows: 100 });
    await expect(
      db.transact(() => Promise.reject(new PlanDriftError('moved', {}))),
    ).rejects.toBeInstanceOf(PlanDriftError);
    expect(pool.client.statements).toContain('ROLLBACK');
    expect(pool.client.statements).not.toContain('COMMIT');
  });

  it('previews through a READ ONLY transaction on the same connection', async () => {
    const pool = new RecordingPool();
    const db = new WriteDb(pool, { statementTimeoutMs: 5000, maxRows: 100 });
    await db.reader.query('select 1');
    expect(pool.client.statements[0]).toBe('BEGIN READ ONLY');
    expect(pool.client.statements.at(-1)).toBe('ROLLBACK');
  });
});

// --- The tools, end to end through a real MCP client over an in-memory transport.

const fakeAdapter = { name: 'fake' } as unknown as QueueAdapter;
const silent = createLogger('silent');

function writerFor(backend: FakeBackend): WriteToolDeps {
  const write: WriteConfig = {
    databaseUrl: WRITE_URL,
    maxJobsPerCall: 5,
    tokenTtlSeconds: 300,
    target: TARGET,
  };
  return {
    backend,
    db: new WriteDb(new RecordingPool(), { statementTimeoutMs: 5000, maxRows: 100 }),
    write,
    confirmations: new ConfirmationStore(300),
    logger: silent,
  };
}

type Era = 'legacy' | 'modern';
type Answer = { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, boolean> };

/**
 * A real v2 client against the server through `serveStdio`, the way
 * production wires it, in either protocol era. With an elicitation handler
 * the client declares form elicitation: on a 2025 connection the server
 * pushes `elicitation/create`; on 2026-07-28 it answers `input_required` and
 * the client retries with the answer (auto-fulfilment, or by hand in manual).
 */
async function connect(
  writer: WriteToolDeps | undefined,
  elicitation?: (message: string) => Answer,
  { era = 'legacy', manual = false }: { era?: Era; manual?: boolean } = {},
): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  serveStdio(
    ({ era: served }) =>
      buildServer({
        adapter: fakeAdapter,
        config: baseConfig(),
        logger: silent,
        logProvider: new NullLogProvider(),
        writer,
        era: served,
      }),
    { transport: serverSide },
  );
  const client = new Client(
    { name: 'test', version: '0' },
    {
      ...(elicitation === undefined ? {} : { capabilities: { elicitation: { form: {} } } }),
      ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      ...(manual ? { inputRequired: { autoFulfill: false } } : {}),
    },
  );
  if (elicitation !== undefined) {
    client.setRequestHandler('elicitation/create', (request) =>
      Promise.resolve(elicitation(request.params.message)),
    );
  }
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await client.callTool({ name, arguments: args });
  const content = response.content as { type: string; text: string }[];
  return { ...(JSON.parse(content[0]!.text) as Record<string, unknown>), isError: response.isError === true };
}

describe.each(['legacy', 'modern'] as const)('write tools over MCP (%s era)', (era) => {
  const open = (writer: WriteToolDeps | undefined, elicitation?: (message: string) => Answer) =>
    connect(writer, elicitation, { era });

  it('are not registered at all unless writes were enabled', async () => {
    const client = await open(undefined);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('diagnose');
    expect(names).not.toContain('retry_job');
    expect(names).not.toContain('cancel_job');
    expect(names).not.toContain('pause_queue');
  });

  it('are registered, and annotated destructive, when enabled', async () => {
    const client = await open(writerFor(new FakeBackend()));
    const { tools } = await client.listTools();
    const retry = tools.find((tool) => tool.name === 'retry_job');
    expect(retry?.annotations?.destructiveHint).toBe(true);
    expect(retry?.annotations?.readOnlyHint).toBe(false);
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['cancel_job', 'pause_queue']));
  });

  it('token flow: the first call previews and changes nothing; the token executes exactly that plan once', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    backend.add('j2', 'completed');
    const client = await open(writerFor(backend));

    const preview = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1', 'j2'] });
    expect(preview['status']).toBe('confirmation_required');
    expect(preview['message']).toContain("Retry 1 job in queue 'q'");
    expect(preview['message']).toContain('j2: state is completed');
    expect(backend.applied).toEqual([]);

    const token = (preview['confirmation'] as { confirmationToken: string }).confirmationToken;
    const done = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1', 'j2'], confirmationToken: token });
    expect(done).toMatchObject({ status: 'executed', changed: ['j1'], confirmedVia: 'token' });
    expect(backend.applied).toEqual([{ action: 'retry', ids: ['j1'] }]);

    const replay = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1', 'j2'], confirmationToken: token });
    expect(replay).toMatchObject({ status: 'confirmation_rejected', isError: true });
    expect(backend.applied).toHaveLength(1);
  });

  it('token flow: a token cannot be spent on a different queue or job set', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    backend.add('j3', 'failed');
    const client = await open(writerFor(backend));

    const preview = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1'] });
    const token = (preview['confirmation'] as { confirmationToken: string }).confirmationToken;
    const swapped = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1', 'j3'], confirmationToken: token });
    expect(swapped).toMatchObject({ status: 'confirmation_rejected', reason: 'mismatch' });
    expect(backend.applied).toEqual([]);
  });

  it('reports a drifted plan as aborted, with nothing changed', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'failed');
    const client = await open(writerFor(backend));
    const preview = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1'] });
    backend.add('j1', 'completed');
    const token = (preview['confirmation'] as { confirmationToken: string }).confirmationToken;
    const result = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1'], confirmationToken: token });
    expect(result).toMatchObject({ status: 'aborted', changed: [], isError: true });
    expect(backend.applied).toEqual([]);
  });

  it('elicitation flow: asks the user with the exact plan and executes only on an explicit yes', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'created');
    const seen: string[] = [];
    const client = await open(writerFor(backend), (message) => {
      seen.push(message);
      return { action: 'accept', content: { confirm: true } };
    });

    const result = await call(client, 'cancel_job', { queue: 'q', jobIds: ['j1'] });
    expect(result).toMatchObject({ status: 'executed', changed: ['j1'], confirmedVia: 'elicitation' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("Cancel 1 job in queue 'q'");
    expect(seen[0]).toContain('database app on localhost:5432 as writer');
    expect(seen[0]).not.toContain('secret');
    expect(backend.applied).toEqual([{ action: 'cancel', ids: ['j1'] }]);
  });

  it('elicitation flow: decline, cancel, or an unticked box changes nothing', async () => {
    for (const answer of [
      { action: 'decline' as const },
      { action: 'cancel' as const },
      { action: 'accept' as const, content: { confirm: false } },
    ]) {
      const backend = new FakeBackend();
      backend.add('j1', 'created');
      const client = await open(writerFor(backend), () => answer);
      const result = await call(client, 'cancel_job', { queue: 'q', jobIds: ['j1'] });
      expect(result['status']).toBe('declined');
      expect(backend.applied).toEqual([]);
    }
  });

  it('elicitation flow: the plan is re-checked under locks after the yes', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'created');
    const client = await open(writerFor(backend), () => {
      backend.add('j1', 'completed'); // finished while the user was reading
      return { action: 'accept', content: { confirm: true } };
    });
    const result = await call(client, 'cancel_job', { queue: 'q', jobIds: ['j1'] });
    expect(result).toMatchObject({ status: 'aborted', changed: [], isError: true });
    expect(backend.applied).toEqual([]);
  });

  it('says nothing_to_do, without asking, when no requested job is eligible', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'completed');
    let asked = false;
    const client = await open(writerFor(backend), () => {
      asked = true;
      return { action: 'accept', content: { confirm: true } };
    });
    const result = await call(client, 'retry_job', { queue: 'q', jobIds: ['j1'] });
    expect(result['status']).toBe('nothing_to_do');
    expect(asked).toBe(false);
  });

  it('reports an unsupported action plainly and never approximates it', async () => {
    const backend = new FakeBackend();
    backend.add('j1', 'created');
    backend.caps = {
      ...backend.caps,
      cancel: { supported: false, reason: 'no cancel on this backend', alternatives: ['do X'] },
    };
    const client = await open(writerFor(backend));
    const cancel = await call(client, 'cancel_job', { queue: 'q', jobIds: ['j1'] });
    expect(cancel).toMatchObject({ status: 'unsupported', reason: 'no cancel on this backend', isError: true });

    const pause = await call(client, 'pause_queue', { queue: 'q' });
    expect(pause).toMatchObject({ status: 'unsupported', reason: 'no pause here', changed: [] });
    expect(backend.applied).toEqual([]);
  });

  it('enforces the per-call job cap in the schema', async () => {
    const client = await open(writerFor(new FakeBackend()));
    const response = await client.callTool({
      name: 'retry_job',
      arguments: { queue: 'q', jobIds: ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'] },
    });
    expect(response.isError).toBe(true);
  });

  it('rejects malformed ids as an invalid request', async () => {
    const client = await open(writerFor(new FakeBackend()));
    const result = await call(client, 'retry_job', { queue: 'q', jobIds: ['not-an-id'] });
    expect(result).toMatchObject({ status: 'invalid_request', isError: true });
  });
});

/**
 * The 2026-07-28 round by hand (manual mode), so the test sees and can tamper
 * with what an auto-fulfilling client hides: the `input_required` result and
 * the `requestState` it carries.
 */
describe('write tools over MCP: the 2026-07-28 elicitation round, by hand', () => {
  const Any = z.looseObject({});
  type Raw = Record<string, unknown> & { resultType?: string; requestState?: string; inputRequests?: Record<string, unknown> };
  const YES = { confirm: { action: 'accept', content: { confirm: true } } };
  const args = { queue: 'q', jobIds: ['j1'] };

  async function setup() {
    const backend = new FakeBackend();
    backend.add('j1', 'created');
    const client = await connect(writerFor(backend), () => ({ action: 'accept', content: { confirm: true } }), {
      era: 'modern',
      manual: true,
    });
    const send = async (extra: Record<string, unknown> = {}, toolArgs: Record<string, unknown> = args): Promise<Raw> => {
      const answer = await client.request(
        { method: 'tools/call', params: { name: 'cancel_job', arguments: toolArgs, ...extra } },
        withInputRequired(Any),
        { allowInputRequired: true },
      );
      const content = (answer as { content?: { text: string }[] }).content;
      return content === undefined ? (answer) : (JSON.parse(content[0]!.text) as Raw);
    };
    return { backend, send };
  }

  it('asks with input_required and a server-minted requestState, and changes nothing', async () => {
    const { backend, send } = await setup();
    const first = await send();
    expect(first.resultType).toBe('input_required');
    expect(first.inputRequests).toHaveProperty('confirm');
    expect(first.requestState).toMatch(/^[0-9a-f]{32}$/);
    expect(backend.applied).toEqual([]);
  });

  it('executes once on the real state with a yes, and refuses the same state again', async () => {
    const { backend, send } = await setup();
    const { requestState } = await send();
    expect(await send({ requestState, inputResponses: YES })).toMatchObject({ status: 'executed', changed: ['j1'] });
    expect(await send({ requestState, inputResponses: YES })).toMatchObject({ status: 'confirmation_rejected' });
    expect(backend.applied).toEqual([{ action: 'cancel', ids: ['j1'] }]);
  });

  it('refuses a forged requestState, even with a yes', async () => {
    const { backend, send } = await setup();
    await send();
    const forged = await send({ requestState: 'f'.repeat(32), inputResponses: YES });
    expect(forged).toMatchObject({ status: 'confirmation_rejected', reason: 'unknown' });
    expect(backend.applied).toEqual([]);
  });

  it('refuses the round state used as a confirmationToken, which would skip the question', async () => {
    const { backend, send } = await setup();
    const { requestState } = await send();
    const skipped = await send({}, { ...args, confirmationToken: requestState });
    expect(skipped).toMatchObject({ status: 'confirmation_rejected', reason: 'mismatch' });
    // Spent by that attempt: the genuine answer can no longer use it either.
    expect(await send({ requestState, inputResponses: YES })).toMatchObject({ status: 'confirmation_rejected' });
    expect(backend.applied).toEqual([]);
  });

  it('refuses the state for different job ids than the ones it asked about', async () => {
    const { backend, send } = await setup();
    backend.add('j2', 'created');
    const { requestState } = await send();
    const swapped = await send({ requestState, inputResponses: YES }, { queue: 'q', jobIds: ['j1', 'j2'] });
    expect(swapped).toMatchObject({ status: 'confirmation_rejected', reason: 'mismatch' });
    expect(backend.applied).toEqual([]);
  });
});
