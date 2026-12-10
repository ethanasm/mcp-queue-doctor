import { asIntOrNull, asString, asStringOrNull } from '../db/identifier.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import { probeSchema } from '../pgboss/probe.js';
import type { SchemaRefs } from '../pgboss/sql.js';
import { excerpt } from './plan.js';
import type {
  JobAction,
  JobRow,
  SqlExecutor,
  UnsupportedCapability,
  WriteBackend,
  WriteCapabilities,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * pg-boss keeps no queue-level run switch in the database. Workers stop
 * fetching when the application calls `offWork(queue)`, which is process
 * state. Pushing `start_after` into the future would look like a pause and
 * is not one: new jobs keep arriving and running, and there is no clean undo.
 */
export const PGBOSS_PAUSE: UnsupportedCapability = {
  supported: false,
  reason:
    'pg-boss has no queue-level pause in the database. Whether a queue is being worked is decided ' +
    'by the application processes calling work()/offWork(), not by any row this server could change.',
  alternatives: [
    'Call boss.offWork(queue) in the application, or stop or scale the worker processes to zero.',
    'Stop the producer if the goal is to stop new work arriving.',
    'cancel_job specific pending jobs, if particular jobs must not run.',
  ],
};

export const PGBOSS_RETRY_EFFECT =
  "Moves each job from 'failed' to 'retry' and raises its retry_limit by one, exactly as pg-boss's " +
  'own retry() does: each job gets one more attempt, at the next fetch.';
export const PGBOSS_CANCEL_EFFECT =
  "Moves each job to 'cancelled' and stamps completed_on, exactly as pg-boss's own cancel() does. " +
  'Cancelled jobs are not run again unless resumed.';

const UNSUPPORTED_SCHEMA = (reason: string): UnsupportedCapability => ({
  supported: false,
  reason: `The pg-boss schema is not one this server supports: ${reason}`,
  alternatives: ['Call server_info for the full probe.'],
});

/**
 * pg-boss writes, mirroring the SQL pg-boss itself runs for `retry()` and
 * `cancel()` (checked against `plans.js` in v11.1.2 and v12.27.0). Column and
 * table names come from the resolved dialect, never from literals, for the
 * same reason the read adapter does it that way.
 */
export class PgBossWriteBackend implements WriteBackend {
  readonly name = 'pg-boss';
  readonly schema: string;
  readonly #reader: ReadOnlyDb;
  #refs: SchemaRefs | null | undefined;
  #unsupportedReason = '';

  constructor(reader: ReadOnlyDb, schema: string) {
    this.#reader = reader;
    this.schema = schema;
  }

  async #resolve(): Promise<SchemaRefs | null> {
    if (this.#refs === undefined) {
      const result = await probeSchema(this.#reader, this.schema);
      this.#refs = result.refs;
      this.#unsupportedReason = result.probe.reason;
    }
    return this.#refs;
  }

  async #requireRefs(): Promise<SchemaRefs> {
    const refs = await this.#resolve();
    if (refs === null) throw new Error(this.#unsupportedReason);
    return refs;
  }

  async capabilities(): Promise<WriteCapabilities> {
    const refs = await this.#resolve();
    if (refs === null) {
      const unsupported = UNSUPPORTED_SCHEMA(this.#unsupportedReason);
      return { retry: unsupported, cancel: unsupported, pause: PGBOSS_PAUSE };
    }
    return {
      retry: { supported: true, effect: PGBOSS_RETRY_EFFECT, eligibleStates: ['failed'] },
      cancel: {
        supported: true,
        effect: PGBOSS_CANCEL_EFFECT,
        eligibleStates: ['created', 'retry', 'active'],
      },
      pause: PGBOSS_PAUSE,
    };
  }

  isValidJobId(id: string): boolean {
    return UUID_RE.test(id);
  }

  async loadJobs(sql: SqlExecutor, ids: readonly string[], lockForUpdate: boolean): Promise<JobRow[]> {
    const refs = await this.#requireRefs();
    const result = await sql.query(
      `select
         ${refs.job('id')}::text as id,
         ${refs.job('name')} as queue,
         ${refs.job('state')}::text as state,
         ${refs.job('retryCount')} as attempts,
         ${refs.job('retryLimit')} as max_attempts,
         ${refs.job('output')} as output
       from ${refs.jobTable}
       where ${refs.job('id')} = any($1::uuid[])
       ${lockForUpdate ? 'for update' : ''}`,
      [ids],
    );
    return (result.rows as Record<string, unknown>[]).map((row) => ({
      id: asString(row['id']),
      queue: asString(row['queue']),
      state: asString(row['state']),
      attempts: asIntOrNull(row['attempts']),
      maxAttempts: asIntOrNull(row['max_attempts']),
      lastError: errorFromOutput(row['output']),
    }));
  }

  judge(action: JobAction, job: JobRow): { eligible: true } | { eligible: false; reason: string } {
    if (action === 'retry') {
      return job.state === 'failed'
        ? { eligible: true }
        : { eligible: false, reason: `state is '${job.state}'; only failed jobs can be retried` };
    }
    return ['created', 'retry', 'active'].includes(job.state)
      ? { eligible: true }
      : { eligible: false, reason: `state is '${job.state}'; the job has already finished` };
  }

  warnings(action: JobAction, jobs: readonly JobRow[]): string[] {
    if (action !== 'cancel') return [];
    const active = jobs.filter((job) => job.state === 'active');
    if (active.length === 0) return [];
    return [
      `${active.length} of these jobs are active. Cancelling marks the row; it does not stop a worker ` +
        'that is still running the job. Confirm no live worker holds them (stuck_jobs shows heartbeat age).',
    ];
  }

  async apply(
    sql: SqlExecutor,
    action: JobAction,
    queue: string,
    ids: readonly string[],
  ): Promise<string[]> {
    const refs = await this.#requireRefs();
    const id = refs.job('id');
    const name = refs.job('name');
    const state = refs.job('state');

    const statement =
      action === 'retry'
        ? `update ${refs.jobTable}
              set ${state} = 'retry',
                  ${refs.job('retryLimit')} = ${refs.job('retryLimit')} + 1,
                  ${refs.job('completedOn')} = null
            where ${name} = $1
              and ${id} = any($2::uuid[])
              and ${state} = 'failed'
            returning ${id}::text as id`
        : `update ${refs.jobTable}
              set ${state} = 'cancelled',
                  ${refs.job('completedOn')} = now()
            where ${name} = $1
              and ${id} = any($2::uuid[])
              and ${state} in ('created', 'retry', 'active')
            returning ${id}::text as id`;

    const result = await sql.query(statement, [queue, ids]);
    return (result.rows as Record<string, unknown>[]).map((row) => asString(row['id']));
  }
}

function errorFromOutput(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === 'string') return excerpt(output);
  if (typeof output === 'object') {
    const message = asStringOrNull((output as Record<string, unknown>)['message']);
    if (message !== null) return excerpt(message);
    return excerpt(JSON.stringify(output));
  }
  return null;
}
