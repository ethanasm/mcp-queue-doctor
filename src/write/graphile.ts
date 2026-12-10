import { asIntOrNull, asString, asStringOrNull, qualify } from '../db/identifier.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import { excerpt } from './plan.js';
import type {
  JobAction,
  JobRow,
  SqlExecutor,
  UnsupportedCapability,
  WriteBackend,
  WriteCapabilities,
} from './types.js';

const BIGINT_RE = /^[1-9][0-9]{0,18}$/;

/** Required for writes: the tables we lock and the admin functions graphile ships. */
const REQUIRED_RELATIONS = ['_private_jobs', '_private_tasks'] as const;
const REQUIRED_FUNCTIONS = ['reschedule_jobs', 'permanently_fail_jobs'] as const;

export const GRAPHILE_CANCEL_REASON = 'Cancelled via mcp-queue-doctor';

export const GRAPHILE_PAUSE: UnsupportedCapability = {
  supported: false,
  reason:
    'graphile-worker has no queue state to pause. A task identifier is not a queue with a run switch, ' +
    'and named job queues only serialise work; locking one by hand would be faking a pause through ' +
    "graphile's private bookkeeping.",
  alternatives: [
    'Stop or scale the worker processes, or remove the task from the worker task list and redeploy.',
    'Stop the producer if the goal is to stop new work arriving.',
    'cancel_job specific pending jobs, if particular jobs must not run.',
  ],
};

export const GRAPHILE_RETRY_EFFECT =
  "Calls graphile-worker's own reschedule_jobs() for each job with run_at = now() and " +
  'attempts = max_attempts - 1, so each permanently failed job gets exactly one more attempt.';
export const GRAPHILE_CANCEL_EFFECT =
  'graphile-worker has no cancelled state. The closest real operation is its own ' +
  `permanently_fail_jobs(), which this calls with the reason "${GRAPHILE_CANCEL_REASON}": the job ` +
  'stays in the table marked permanently failed, will not run, and can still be retried later.';

/**
 * graphile-worker writes go through graphile's own admin SQL functions
 * (`reschedule_jobs`, `permanently_fail_jobs`) rather than hand-written
 * updates, so the change is the one graphile documents. Those functions
 * already refuse rows locked within the last four hours; eligibility here is
 * stricter and refuses any locked row, so a job a worker holds is never
 * touched.
 *
 * Verified against graphile-worker 0.17.3.
 */
export class GraphileWriteBackend implements WriteBackend {
  readonly name = 'graphile-worker';
  readonly schema: string;
  readonly #reader: ReadOnlyDb;
  #missing: string[] | undefined;

  constructor(reader: ReadOnlyDb, schema: string) {
    this.#reader = reader;
    this.schema = schema;
  }

  async #checkInstall(): Promise<string[]> {
    if (this.#missing !== undefined) return this.#missing;
    const relations = await this.#reader.query<{ name: string }>(
      `select table_name as name from information_schema.tables where table_schema = $1`,
      [this.schema],
      { maxRows: 10_000 },
    );
    const functions = await this.#reader.query<{ name: string }>(
      `select p.proname as name
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = $1`,
      [this.schema],
      { maxRows: 10_000 },
    );
    const have = new Set([...relations.rows, ...functions.rows].map((row) => row.name));
    this.#missing = [...REQUIRED_RELATIONS, ...REQUIRED_FUNCTIONS].filter((name) => !have.has(name));
    return this.#missing;
  }

  async capabilities(): Promise<WriteCapabilities> {
    const missing = await this.#checkInstall();
    if (missing.length > 0) {
      const unsupported: UnsupportedCapability = {
        supported: false,
        reason:
          `Schema "${this.schema}" is missing ${missing.join(', ')}, so this is not a graphile-worker ` +
          'installation this server can write to (0.16+ is required).',
        alternatives: ['Call server_info for the full probe.'],
      };
      return { retry: unsupported, cancel: unsupported, pause: GRAPHILE_PAUSE };
    }
    return {
      retry: { supported: true, effect: GRAPHILE_RETRY_EFFECT, eligibleStates: ['failed'] },
      cancel: { supported: true, effect: GRAPHILE_CANCEL_EFFECT, eligibleStates: ['created', 'retry'] },
      pause: GRAPHILE_PAUSE,
    };
  }

  isValidJobId(id: string): boolean {
    return BIGINT_RE.test(id);
  }

  async loadJobs(sql: SqlExecutor, ids: readonly string[], lockForUpdate: boolean): Promise<JobRow[]> {
    const jobs = qualify(this.schema, '_private_jobs');
    const tasks = qualify(this.schema, '_private_tasks');
    const result = await sql.query(
      `select
         j.id::text as id,
         t.identifier as queue,
         case
           when j.locked_at is not null then 'active'
           when j.attempts >= j.max_attempts then 'failed'
           when j.attempts > 0 then 'retry'
           else 'created'
         end as state,
         j.attempts::int as attempts,
         j.max_attempts::int as max_attempts,
         j.last_error
       from ${jobs} j
       join ${tasks} t on t.id = j.task_id
       where j.id = any($1::bigint[])
       ${lockForUpdate ? 'for update of j' : ''}`,
      [ids],
    );
    return (result.rows as Record<string, unknown>[]).map((row) => {
      const lastError = asStringOrNull(row['last_error']);
      return {
        id: asString(row['id']),
        queue: asString(row['queue']),
        state: asString(row['state']),
        attempts: asIntOrNull(row['attempts']),
        maxAttempts: asIntOrNull(row['max_attempts']),
        lastError: lastError === null ? null : excerpt(lastError),
      };
    });
  }

  judge(action: JobAction, job: JobRow): { eligible: true } | { eligible: false; reason: string } {
    if (job.state === 'active') {
      return {
        eligible: false,
        reason: 'the job is locked by a worker; graphile-worker refuses to change a held job, and so does this server',
      };
    }
    if (action === 'retry') {
      return job.state === 'failed'
        ? { eligible: true }
        : {
            eligible: false,
            reason: `state is '${job.state}' (attempts ${job.attempts}/${job.maxAttempts}); only permanently failed jobs can be retried`,
          };
    }
    return job.state === 'created' || job.state === 'retry'
      ? { eligible: true }
      : { eligible: false, reason: `state is '${job.state}'; the job is already permanently failed` };
  }

  warnings(action: JobAction): string[] {
    return action === 'cancel'
      ? ['graphile-worker has no cancelled state: these jobs will be marked permanently failed, not cancelled.']
      : [];
  }

  async apply(
    sql: SqlExecutor,
    action: JobAction,
    _queue: string,
    ids: readonly string[],
  ): Promise<string[]> {
    const fn = (name: string): string => `${qualify(this.schema, name)}`;
    if (action === 'cancel') {
      const result = await sql.query(
        `select id::text as id from ${fn('permanently_fail_jobs')}($1::bigint[], $2::text)`,
        [ids, GRAPHILE_CANCEL_REASON],
      );
      return (result.rows as Record<string, unknown>[]).map((row) => asString(row['id']));
    }

    // reschedule_jobs takes one attempts value for every id, but each job has
    // its own max_attempts, so grant the single extra attempt one job at a time.
    const changed: string[] = [];
    for (const id of ids) {
      const result = await sql.query(
        `select r.id::text as id
           from ${fn('_private_jobs')} j,
                lateral ${fn('reschedule_jobs')}(
                  array[j.id],
                  run_at := now(),
                  attempts := greatest(j.max_attempts - 1, 0)
                ) r
          where j.id = $1::bigint`,
        [id],
      );
      for (const row of result.rows as Record<string, unknown>[]) changed.push(asString(row['id']));
    }
    return changed;
  }
}
