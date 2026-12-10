import { asInt, asIntOrNull, asIsoOrNull, asString, asStringOrNull } from '../db/identifier.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import { isInternalQueue } from './dialect.js';
import { probeSchema, type ProbeResult } from './probe.js';
import type { SchemaRefs } from './sql.js';
import type {
  DuplicateFiring,
  FailedJob,
  FailureBreakdown,
  FailureBucket,
  JobDetail,
  QueueAdapter,
  QueueConfig,
  QueueSummary,
  ScheduleRow,
  SchemaProbe,
  StuckJob,
  QueueOverviewOptions,
  FailedJobsOptions,
  StuckJobsOptions,
} from '../queue/types.js';

export class UnsupportedSchemaError extends Error {
  readonly probe: SchemaProbe;

  constructor(probe: SchemaProbe) {
    super(probe.reason);
    this.name = 'UnsupportedSchemaError';
    this.probe = probe;
  }
}

/** Seconds → an interval expression, built from a bound parameter. */
const SECONDS = (placeholder: string): string => `(${placeholder}::int * interval '1 second')`;

/**
 * Read-only pg-boss adapter.
 *
 * Every statement is built from a {@link SchemaRefs} resolved by the probe, so
 * no pg-boss table or column name appears as a literal below. Supporting a new
 * pg-boss layout means editing `dialect.ts`; the queries follow automatically.
 */
export class PgBossAdapter implements QueueAdapter {
  readonly name = 'pg-boss';

  readonly #db: ReadOnlyDb;
  readonly #schema: string;
  #resolved: ProbeResult | null = null;

  constructor(db: ReadOnlyDb, schema: string) {
    this.#db = db;
    this.#schema = schema;
  }

  async probeSchema(): Promise<SchemaProbe> {
    return (await this.#resolve()).probe;
  }

  /** Force the next call to re-probe — used after a suspected upgrade. */
  invalidate(): void {
    this.#resolved = null;
  }

  async #resolve(): Promise<ProbeResult> {
    this.#resolved ??= await probeSchema(this.#db, this.#schema);
    return this.#resolved;
  }

  /**
   * The gate every data method passes through. An unsupported schema raises a
   * typed error carrying the full probe, so the tool layer can hand the caller
   * a real explanation instead of a SQL error.
   */
  async #refs(): Promise<SchemaRefs> {
    const resolved = await this.#resolve();
    if (resolved.refs === null) throw new UnsupportedSchemaError(resolved.probe);
    return resolved.refs;
  }

  /** Database clock, so schedule maths never depends on the client's clock. */
  async now(): Promise<Date> {
    const result = await this.#db.query<{ now: string | Date }>('select now() as now', [], {
      maxRows: 1,
    });
    const raw = result.rows[0]?.now;
    const parsed = raw instanceof Date ? raw : new Date(String(raw));
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  async queueConfigs(): Promise<QueueConfig[]> {
    const refs = await this.#refs();
    if (!refs.hasQueueTable) return [];

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         ${refs.queueCol('name')} as queue,
         ${refs.queueCol('policy')} as policy,
         ${refs.queueCol('retryLimit')} as retry_limit,
         ${refs.queueCol('expireSeconds')} as expire_seconds,
         ${refs.queueCol('deleteAfterSeconds')} as deletion_seconds,
         ${refs.queueCol('deadLetter')} as dead_letter,
         ${refs.queueCol('createdOn')} as created_at
       from ${refs.queueTable}
       order by 1`,
      [],
      { maxRows: 5_000 },
    );

    return result.rows.map((row) => ({
      queue: asString(row['queue']),
      policy: asStringOrNull(row['policy']),
      retryLimit: asIntOrNull(row['retry_limit']),
      expireSeconds: asIntOrNull(row['expire_seconds']),
      deleteAfterSeconds: asIntOrNull(row['deletion_seconds']),
      deadLetter: asStringOrNull(row['dead_letter']),
      createdAt: asIsoOrNull(row['created_at']),
    }));
  }

  /**
   * Per-queue state counts.
   *
   * Counted live from the job table rather than read from pg-boss's own
   * maintained counters: those are updated by the monitor, so during exactly
   * the incident you are diagnosing they are the numbers most likely to be
   * stale.
   *
   * Queues registered but holding no rows are merged in with zeros — a queue
   * that has gone completely silent is a finding, and it cannot be one if it
   * is simply absent from a `GROUP BY`.
   */
  async queueOverview(options: QueueOverviewOptions): Promise<QueueSummary[]> {
    const refs = await this.#refs();
    const state = `j.${refs.job('state')}::text`;
    const completedOn = `j.${refs.job('completedOn')}`;
    const createdOn = `j.${refs.job('createdOn')}`;
    const startedOn = `j.${refs.job('startedOn')}`;
    // Finished-at is completed_on, but a row can reach a terminal state
    // without one; created_on is the honest fallback.
    const finishedAt = `coalesce(${completedOn}, ${createdOn})`;

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('name')} as queue,
         count(*)::int as total_rows,
         count(*) filter (where ${state} = 'created')::int as created,
         count(*) filter (where ${state} = 'retry')::int as retry,
         count(*) filter (where ${state} = 'active')::int as active,
         count(*) filter (where ${state} = 'active' and ${startedOn} < now() - ${SECONDS('$2')})::int as stuck_active,
         count(*) filter (where ${state} = 'completed' and ${finishedAt} > now() - ${SECONDS('$1')})::int as completed_window,
         count(*) filter (where ${state} = 'failed' and ${finishedAt} > now() - ${SECONDS('$1')})::int as failed_window,
         count(*) filter (where ${state} = 'cancelled' and ${finishedAt} > now() - ${SECONDS('$1')})::int as cancelled_window,
         count(*) filter (where ${state} = 'failed')::int as failed_all_time,
         extract(epoch from (now() - min(${startedOn}) filter (where ${state} = 'active')))::int as oldest_active_age_seconds,
         max(${createdOn}) as newest_created_at
       from ${refs.jobTable} j
       group by j.${refs.job('name')}
       order by 1`,
      [options.windowSeconds, options.stuckAfterSeconds],
      { maxRows: 5_000 },
    );

    const configs = await this.queueConfigs();
    const configByQueue = new Map(configs.map((config) => [config.queue, config]));

    const summaries = result.rows.map((row): QueueSummary => {
      const queue = asString(row['queue']);
      return {
        queue,
        created: asInt(row['created']),
        retry: asInt(row['retry']),
        active: asInt(row['active']),
        stuckActive: asInt(row['stuck_active']),
        completedInWindow: asInt(row['completed_window']),
        failedInWindow: asInt(row['failed_window']),
        cancelledInWindow: asInt(row['cancelled_window']),
        totalRows: asInt(row['total_rows']),
        failedAllTime: asInt(row['failed_all_time']),
        oldestActiveAgeSeconds: asIntOrNull(row['oldest_active_age_seconds']),
        newestCreatedAt: asIsoOrNull(row['newest_created_at']),
        config: configByQueue.get(queue) ?? null,
        internal: isInternalQueue(refs.dialect, queue),
      };
    });

    const seen = new Set(summaries.map((summary) => summary.queue));
    for (const config of configs) {
      if (seen.has(config.queue)) continue;
      summaries.push({
        queue: config.queue,
        created: 0,
        retry: 0,
        active: 0,
        stuckActive: 0,
        completedInWindow: 0,
        failedInWindow: 0,
        cancelledInWindow: 0,
        totalRows: 0,
        failedAllTime: 0,
        oldestActiveAgeSeconds: null,
        newestCreatedAt: null,
        config,
        internal: isInternalQueue(refs.dialect, config.queue),
      });
    }

    return summaries.sort((a, b) => a.queue.localeCompare(b.queue));
  }

  /**
   * Failures bounded on when they *finished*, not on the mere presence of a
   * `failed` row. pg-boss keeps terminal rows for the queue's retention
   * (days), so an unbounded count reports failures from long-fixed bugs and
   * contradicts every windowed view beside it.
   */
  async failedJobs(options: FailedJobsOptions): Promise<FailedJob[]> {
    const refs = await this.#refs();
    const finishedAt = `coalesce(j.${refs.job('completedOn')}, j.${refs.job('createdOn')})`;

    const result = await this.#db.query<Record<string, unknown>>(
      `select * from (
         select
           j.${refs.job('id')}::text as id,
           j.${refs.job('name')} as queue,
           j.${refs.job('createdOn')} as created_at,
           j.${refs.job('startedOn')} as started_at,
           j.${refs.job('completedOn')} as failed_at,
           j.${refs.job('retryCount')}::int as retry_count,
           ${refs.has('retryLimit') ? `j.${refs.job('retryLimit')}::int` : 'null::int'} as retry_limit,
           extract(epoch from (j.${refs.job('completedOn')} - j.${refs.job('startedOn')}))::int as duration_seconds,
           ${this.#errorExpression(refs)} as error_message,
           ${finishedAt} as finished_at,
           row_number() over (partition by j.${refs.job('name')} order by ${finishedAt} desc) as queue_rank
         from ${refs.jobTable} j
         where j.${refs.job('state')}::text = 'failed'
           and ${finishedAt} > now() - ${SECONDS('$1')}
           and ($2::text is null or j.${refs.job('name')} = $2::text)
       ) f
       where $4::int is null or f.queue_rank <= $4::int
       order by f.finished_at desc
       limit $3::int`,
      [options.windowSeconds, options.queue ?? null, options.limit, options.perQueueLimit ?? null],
      { maxRows: options.limit },
    );

    return result.rows.map((row) => ({
      id: asString(row['id']),
      queue: asString(row['queue']),
      createdAt: asIsoOrNull(row['created_at']),
      startedAt: asIsoOrNull(row['started_at']),
      failedAt: asIsoOrNull(row['failed_at']),
      retryCount: asInt(row['retry_count']),
      retryLimit: asIntOrNull(row['retry_limit']),
      durationSeconds: asIntOrNull(row['duration_seconds']),
      errorMessage: asStringOrNull(row['error_message']),
    }));
  }

  /**
   * Failure shape per queue: how many, spread over what span, and dominated by
   * which error. This is what separates "one bad deploy" from "a retry storm
   * against a rate-limited upstream", and neither a raw count nor a job list
   * can make that call.
   */
  async failureBreakdown(windowSeconds: number, topN = 5): Promise<FailureBreakdown[]> {
    const refs = await this.#refs();
    const finishedAt = `coalesce(j.${refs.job('completedOn')}, j.${refs.job('createdOn')})`;
    const failedInWindow = `j.${refs.job('state')}::text = 'failed' and ${finishedAt} > now() - ${SECONDS('$1')}`;

    const errorRows = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('name')} as queue,
         ${this.#errorExpression(refs)} as error_message,
         count(*)::int as count,
         min(${finishedAt}) as first_at,
         max(${finishedAt}) as last_at
       from ${refs.jobTable} j
       where ${failedInWindow}
       group by 1, 2
       order by 3 desc`,
      [windowSeconds],
      { maxRows: 5_000 },
    );

    const bucketRows = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('name')} as queue,
         date_trunc('minute', ${finishedAt}) as bucket_start,
         count(*)::int as count
       from ${refs.jobTable} j
       where ${failedInWindow}
       group by 1, 2
       order by 1, 2`,
      [windowSeconds],
      { maxRows: 10_000 },
    );

    const bucketsByQueue = new Map<string, FailureBucket[]>();
    for (const row of bucketRows.rows) {
      const queue = asString(row['queue']);
      const bucketStart = asIsoOrNull(row['bucket_start']);
      if (bucketStart === null) continue;
      const list = bucketsByQueue.get(queue) ?? [];
      list.push({ bucketStart, count: asInt(row['count']) });
      bucketsByQueue.set(queue, list);
    }

    const byQueue = new Map<string, FailureBreakdown>();
    for (const row of errorRows.rows) {
      const queue = asString(row['queue']);
      const count = asInt(row['count']);
      const message = asStringOrNull(row['error_message']) ?? '(no error message recorded)';
      const firstAt = asIsoOrNull(row['first_at']);
      const lastAt = asIsoOrNull(row['last_at']);

      const existing = byQueue.get(queue);
      if (existing === undefined) {
        byQueue.set(queue, {
          queue,
          total: count,
          topErrors: [{ message, count }],
          buckets: bucketsByQueue.get(queue) ?? [],
          firstAt,
          lastAt,
        });
        continue;
      }

      byQueue.set(queue, {
        queue,
        total: existing.total + count,
        topErrors: [...existing.topErrors, { message, count }]
          .sort((a, b) => b.count - a.count)
          .slice(0, topN),
        buckets: existing.buckets,
        firstAt: minIso(existing.firstAt, firstAt),
        lastAt: maxIso(existing.lastAt, lastAt),
      });
    }

    return [...byQueue.values()].sort((a, b) => b.total - a.total);
  }

  async stuckJobs(options: StuckJobsOptions): Promise<StuckJob[]> {
    const refs = await this.#refs();
    const startedOn = `j.${refs.job('startedOn')}`;

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('id')}::text as id,
         j.${refs.job('name')} as queue,
         ${startedOn} as started_at,
         extract(epoch from (now() - ${startedOn}))::int as active_seconds,
         ${refs.has('expireSeconds') ? `j.${refs.job('expireSeconds')}::int` : 'null::int'} as expire_seconds,
         ${
           refs.has('heartbeatOn')
             ? `extract(epoch from (now() - j.${refs.job('heartbeatOn')}))::int`
             : 'null::int'
         } as heartbeat_age_seconds,
         ${refs.has('heartbeatSeconds') ? `j.${refs.job('heartbeatSeconds')}::int` : 'null::int'} as heartbeat_seconds
       from ${refs.jobTable} j
       where j.${refs.job('state')}::text = 'active'
         and ${startedOn} < now() - ${SECONDS('$1')}
       order by ${startedOn} asc
       limit $2::int`,
      [options.olderThanSeconds, options.limit],
      { maxRows: options.limit },
    );

    return result.rows.map((row) => ({
      id: asString(row['id']),
      queue: asString(row['queue']),
      startedAt: asIsoOrNull(row['started_at']),
      activeSeconds: asInt(row['active_seconds']),
      expireSeconds: asIntOrNull(row['expire_seconds']),
      heartbeatAgeSeconds: asIntOrNull(row['heartbeat_age_seconds']),
      heartbeatSeconds: asIntOrNull(row['heartbeat_seconds']),
    }));
  }

  async jobDetail(jobId: string): Promise<JobDetail | null> {
    const refs = await this.#refs();

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('id')}::text as id,
         j.${refs.job('name')} as queue,
         j.${refs.job('state')}::text as state,
         j.${refs.job('createdOn')} as created_at,
         j.${refs.job('startedOn')} as started_at,
         j.${refs.job('completedOn')} as completed_at,
         j.${refs.job('keepUntil')} as keep_until,
         ${refs.has('startAfter') ? `j.${refs.job('startAfter')}` : 'null::timestamptz'} as start_after,
         j.${refs.job('retryCount')}::int as retry_count,
         ${refs.has('retryLimit') ? `j.${refs.job('retryLimit')}::int` : 'null::int'} as retry_limit,
         ${refs.has('expireSeconds') ? `j.${refs.job('expireSeconds')}::int` : 'null::int'} as expire_seconds,
         ${refs.has('deadLetter') ? `j.${refs.job('deadLetter')}` : 'null::text'} as dead_letter,
         ${refs.has('policy') ? `j.${refs.job('policy')}` : 'null::text'} as policy,
         extract(epoch from (coalesce(j.${refs.job('completedOn')}, now()) - j.${refs.job('startedOn')}))::int as duration_seconds,
         ${refs.has('output') ? `j.${refs.job('output')}` : 'null::jsonb'} as output,
         ${refs.has('data') ? `j.${refs.job('data')}` : 'null::jsonb'} as data
       from ${refs.jobTable} j
       -- Compared as text so a caller passing something that is not a UUID
       -- gets an empty result rather than SQLSTATE 22P02.
       where j.${refs.job('id')}::text = $1
       limit 1`,
      [jobId],
      { maxRows: 1 },
    );

    const row = result.rows[0];
    if (row === undefined) return null;

    return {
      id: asString(row['id']),
      queue: asString(row['queue']),
      state: asString(row['state']),
      createdAt: asIsoOrNull(row['created_at']),
      startedAt: asIsoOrNull(row['started_at']),
      completedAt: asIsoOrNull(row['completed_at']),
      keepUntil: asIsoOrNull(row['keep_until']),
      startAfter: asIsoOrNull(row['start_after']),
      retryCount: asInt(row['retry_count']),
      retryLimit: asIntOrNull(row['retry_limit']),
      expireSeconds: asIntOrNull(row['expire_seconds']),
      deadLetter: asStringOrNull(row['dead_letter']),
      policy: asStringOrNull(row['policy']),
      durationSeconds: asIntOrNull(row['duration_seconds']),
      output: row['output'] ?? null,
      data: row['data'] ?? null,
    };
  }

  async schedules(): Promise<ScheduleRow[]> {
    const refs = await this.#refs();
    if (!refs.hasScheduleTable) return [];

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         ${refs.scheduleCol('name')} as queue,
         ${refs.scheduleCol('key')} as key,
         ${refs.scheduleCol('cron')} as cron,
         ${refs.scheduleCol('timezone')} as timezone,
         ${refs.scheduleCol('updatedOn')} as updated_at,
         ${refs.scheduleCol('createdOn')} as created_at
       from ${refs.scheduleTable}
       order by 1`,
      [],
      { maxRows: 5_000 },
    );

    return result.rows.map((row) => ({
      queue: asString(row['queue']),
      key: asStringOrNull(row['key']),
      cron: String(row['cron']),
      timezone: asStringOrNull(row['timezone']) ?? 'UTC',
      updatedAt: asIsoOrNull(row['updated_at']),
      createdAt: asIsoOrNull(row['created_at']),
    }));
  }

  /** Most recent enqueue per named queue, used to test schedule expectations. */
  async lastFiredAt(queues: readonly string[]): Promise<Map<string, string>> {
    const refs = await this.#refs();
    if (queues.length === 0) return new Map();

    const result = await this.#db.query<Record<string, unknown>>(
      `select j.${refs.job('name')} as queue, max(j.${refs.job('createdOn')}) as last_fired
         from ${refs.jobTable} j
        where j.${refs.job('name')} = any($1::text[])
        group by 1`,
      [[...queues]],
      { maxRows: 5_000 },
    );

    const map = new Map<string, string>();
    for (const row of result.rows) {
      const iso = asIsoOrNull(row['last_fired']);
      if (iso !== null) map.set(asString(row['queue']), iso);
    }
    return map;
  }

  /**
   * Cron queues enqueued more than once for the same instant.
   *
   * Scoped to scheduled queues on purpose: a hand-driven queue receiving many
   * jobs at once is normal throughput, whereas a cron queue should produce
   * exactly one job per tick. Two means the scheduler is registered twice.
   */
  async duplicateFirings(
    queues: readonly string[],
    windowSeconds: number,
    limit = 50,
  ): Promise<DuplicateFiring[]> {
    const refs = await this.#refs();
    if (queues.length === 0) return [];

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.${refs.job('name')} as queue,
         date_trunc('second', j.${refs.job('createdOn')}) as fired_at,
         count(*)::int as count
       from ${refs.jobTable} j
       where j.${refs.job('name')} = any($1::text[])
         and j.${refs.job('createdOn')} > now() - ${SECONDS('$2')}
       group by 1, 2
       having count(*) > 1
       order by 3 desc, 2 desc
       limit $3::int`,
      [[...queues], windowSeconds, limit],
      { maxRows: limit },
    );

    return result.rows.flatMap((row) => {
      const firedAt = asIsoOrNull(row['fired_at']);
      if (firedAt === null) return [];
      return [{ queue: asString(row['queue']), firedAt, count: asInt(row['count']) }];
    });
  }

  /**
   * pg-boss records a failure payload as jsonb whose shape depends on what the
   * handler threw, so pick the useful string out of the likely shapes and
   * truncate — an error message is evidence, not a payload dump.
   */
  #errorExpression(refs: SchemaRefs): string {
    if (!refs.has('output')) return 'null::text';
    const output = `j.${refs.job('output')}`;
    return `left(
      case
        when ${output} is null then null
        when jsonb_typeof(${output}) = 'object'
          then coalesce(${output} ->> 'message', ${output} ->> 'error', ${output}::text)
        when jsonb_typeof(${output}) = 'string' then ${output} #>> '{}'
        else ${output}::text
      end, 500)`;
  }
}

function minIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function maxIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}
