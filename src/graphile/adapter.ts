import { asInt, asIntOrNull, asIsoOrNull, asString, asStringOrNull, qualify } from '../db/identifier.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import type {
  DuplicateFiring,
  FailedJob,
  FailedJobsOptions,
  FailureBreakdown,
  FailureBucket,
  JobDetail,
  QueueAdapter,
  QueueCapabilities,
  QueueConfig,
  QueueOverviewOptions,
  QueueSummary,
  ScheduleRow,
  SchemaProbe,
  StuckJob,
  StuckJobsOptions,
} from '../queue/types.js';

/**
 * graphile-worker adapter.
 *
 * The second backend, and the one that proves the boundary is real: it shares
 * no SQL with the pg-boss adapter, because graphile does not merely name
 * things differently — it models work differently.
 *
 * Three differences drive everything below:
 *
 * 1. **There is no state column.** State is derived from `locked_at`,
 *    `attempts` and `max_attempts`.
 * 2. **Completed jobs are deleted.** Not retained under a policy — gone. So
 *    "how many completed in the last day" has no answer at any price, and the
 *    retention-window rule has nothing to be confused about.
 * 3. **Cron expressions live in a file, not the database.** `_private_known_crontabs`
 *    records identifiers and last execution, but not the schedule, so no
 *    expectation can be derived.
 *
 * Each of those becomes a capability flag rather than a zero. A zero would
 * read like a measurement; the flag says the question does not apply here.
 *
 * Verified against graphile-worker 0.17.3.
 */

/** Physical names, kept in one place for the same reason as the pg-boss dialect. */
const GRAPHILE = {
  schemaDefault: 'graphile_worker',
  /** A view that denormalises task identifier and queue name for us. */
  jobsView: 'jobs',
  crontabs: '_private_known_crontabs',
  migrations: 'migrations',
  identifyingColumns: [
    'task_identifier',
    'attempts',
    'max_attempts',
    'locked_at',
    'run_at',
    'created_at',
    'updated_at',
  ],
} as const;

const CAPABILITIES: QueueCapabilities = {
  // Completed jobs are deleted outright.
  retainsFinishedJobs: false,
  // No per-job expiry; graphile bounds work with a worker-side lock timeout.
  jobExpiry: false,
  heartbeats: false,
  // The crontab table records identifiers, not expressions.
  schedules: false,
  queueConfig: false,
  firingHistory: false,
};

const UNSUPPORTED_CAPABILITIES: QueueCapabilities = {
  retainsFinishedJobs: false,
  jobExpiry: false,
  heartbeats: false,
  schedules: false,
  queueConfig: false,
  firingHistory: false,
};

const SECONDS = (placeholder: string): string => `(${placeholder}::int * interval '1 second')`;

/**
 * Derived state, in the vocabulary the rules already speak. Mapped onto
 * pg-boss's state names deliberately: the rules should not have to learn a
 * second set of words for the same conditions.
 */
const STATE_EXPR = `
  case
    when j.locked_at is not null then 'active'
    when j.attempts >= j.max_attempts then 'failed'
    when j.attempts > 0 then 'retry'
    else 'created'
  end`;

export class GraphileUnsupportedError extends Error {
  readonly probe: SchemaProbe;

  constructor(probe: SchemaProbe) {
    super(probe.reason);
    this.name = 'GraphileUnsupportedError';
    this.probe = probe;
  }
}

export class GraphileWorkerAdapter implements QueueAdapter {
  readonly name = 'graphile-worker';

  readonly #db: ReadOnlyDb;
  readonly #schema: string;
  #probe: SchemaProbe | null = null;

  constructor(db: ReadOnlyDb, schema: string = GRAPHILE.schemaDefault) {
    this.#db = db;
    this.#schema = schema;
  }

  get #jobs(): string {
    return qualify(this.#schema, GRAPHILE.jobsView);
  }

  async probeSchema(): Promise<SchemaProbe> {
    if (this.#probe !== null) return this.#probe;

    const tableRows = await this.#db.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = $1 order by 1`,
      [this.#schema],
      { maxRows: 10_000 },
    );
    const tables = tableRows.rows.map((row) => row.table_name);
    const relations = new Set(tables);

    const columnRows = await this.#db.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = $1 and table_name = $2`,
      [this.#schema, GRAPHILE.jobsView],
      { maxRows: 10_000 },
    );
    const columns = new Set(columnRows.rows.map((row) => row.column_name));

    const missing = GRAPHILE.identifyingColumns.filter((column) => !columns.has(column));
    const supported = relations.has(GRAPHILE.jobsView) && missing.length === 0;

    // graphile tracks its schema by migration id rather than a version row.
    const schemaVersion = relations.has(GRAPHILE.migrations)
      ? await this.#readMigrationVersion()
      : null;

    this.#probe = {
      backend: this.name,
      capabilities: supported ? CAPABILITIES : UNSUPPORTED_CAPABILITIES,
      schema: this.#schema,
      tables,
      schemaVersion,
      dialect: supported
        ? {
            id: 'graphile-worker-v0.17',
            label: 'graphile-worker 0.17 (jobs view, derived state)',
            supported: true,
            versionVerified: schemaVersion !== null,
            verifiedAgainst: [{ schemaVersion: schemaVersion ?? 0, release: 'graphile-worker 0.17.3' }],
          }
        : null,
      features: [...columns].sort(),
      hasQueueTable: false,
      hasScheduleTable: relations.has(GRAPHILE.crontabs),
      supported,
      reason: supported
        ? `Schema "${this.#schema}" looks like a graphile-worker installation.`
        : relations.has(GRAPHILE.jobsView)
          ? `Schema "${this.#schema}" has a jobs view but is missing expected column(s): ${missing.join(', ')}.`
          : `Schema "${this.#schema}" has no "${GRAPHILE.jobsView}" relation, so it does not look like graphile-worker. ` +
            `Found: ${tables.slice(0, 20).join(', ') || '(nothing)'}.`,
      limitations: supported ? this.#limitations() : [],
    };
    return this.#probe;
  }

  #limitations(): string[] {
    return [
      'graphile-worker deletes a job when it succeeds, so completion counts and the retention-window ' +
        'check do not apply — a queue processing thousands of jobs an hour will still show almost no rows.',
      'There is no per-job expiry, so jobs killed at a limit cannot be told apart from jobs that failed ' +
        'on their own.',
      'There are no worker heartbeats, so a stuck job can only be judged by how long it has been locked.',
      'Cron expressions live in the crontab file rather than the database, so missed-schedule detection ' +
        'is unavailable — only the identifiers and last-execution times are stored.',
    ];
  }

  async #readMigrationVersion(): Promise<number | null> {
    const rows = await this.#db.query<{ version: number | string | null }>(
      `select max(id) as version from ${qualify(this.#schema, GRAPHILE.migrations)}`,
      [],
      { maxRows: 1 },
    );
    return asIntOrNull(rows.rows[0]?.version);
  }

  async #require(): Promise<void> {
    const probe = await this.probeSchema();
    if (!probe.supported) throw new GraphileUnsupportedError(probe);
  }

  async now(): Promise<Date> {
    const result = await this.#db.query<{ now: string | Date }>('select now() as now', [], {
      maxRows: 1,
    });
    const raw = result.rows[0]?.now;
    const parsed = raw instanceof Date ? raw : new Date(String(raw ?? ''));
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  /** No per-queue configuration exists in graphile-worker. */
  queueConfigs(): Promise<QueueConfig[]> {
    return Promise.resolve([]);
  }

  async queueOverview(options: QueueOverviewOptions): Promise<QueueSummary[]> {
    await this.#require();

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.task_identifier as queue,
         count(*)::int as total_rows,
         count(*) filter (where j.locked_at is null and j.attempts = 0)::int as created,
         count(*) filter (where j.locked_at is null and j.attempts > 0 and j.attempts < j.max_attempts)::int as retry,
         count(*) filter (where j.locked_at is not null)::int as active,
         count(*) filter (where j.locked_at is not null and j.locked_at < now() - ${SECONDS('$2')})::int as stuck_active,
         count(*) filter (where j.locked_at is null and j.attempts >= j.max_attempts)::int as failed_all_time,
         count(*) filter (
           where j.locked_at is null and j.attempts >= j.max_attempts
             and j.updated_at > now() - ${SECONDS('$1')}
         )::int as failed_window,
         extract(epoch from (now() - min(j.locked_at) filter (where j.locked_at is not null)))::int as oldest_active_age_seconds,
         max(j.created_at) as newest_created_at
       from ${this.#jobs} j
       group by j.task_identifier
       order by 1`,
      [options.windowSeconds, options.stuckAfterSeconds],
      { maxRows: 5_000 },
    );

    return result.rows.map((row) => ({
      queue: asString(row['queue']),
      created: asInt(row['created']),
      retry: asInt(row['retry']),
      active: asInt(row['active']),
      stuckActive: asInt(row['stuck_active']),
      // Successes leave no trace, so this is structurally unknowable rather
      // than zero. The capability flag is what carries that distinction.
      completedInWindow: 0,
      failedInWindow: asInt(row['failed_window']),
      cancelledInWindow: 0,
      totalRows: asInt(row['total_rows']),
      failedAllTime: asInt(row['failed_all_time']),
      oldestActiveAgeSeconds: asIntOrNull(row['oldest_active_age_seconds']),
      newestCreatedAt: asIsoOrNull(row['newest_created_at']),
      config: null,
      internal: false,
    }));
  }

  async failedJobs(options: FailedJobsOptions): Promise<FailedJob[]> {
    await this.#require();

    const result = await this.#db.query<Record<string, unknown>>(
      `select * from (
         select
           j.id::text as id,
           j.task_identifier as queue,
           j.created_at,
           j.locked_at as started_at,
           j.updated_at as failed_at,
           j.attempts::int as retry_count,
           j.max_attempts::int as retry_limit,
           left(j.last_error, 500) as error_message,
           row_number() over (partition by j.task_identifier order by j.updated_at desc) as queue_rank
         from ${this.#jobs} j
         where j.locked_at is null and j.attempts >= j.max_attempts
           and j.updated_at > now() - ${SECONDS('$1')}
           and ($2::text is null or j.task_identifier = $2::text)
       ) f
       where $4::int is null or f.queue_rank <= $4::int
       order by f.failed_at desc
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
      // graphile clears locked_at on failure, so no run duration survives.
      durationSeconds: null,
      errorMessage: asStringOrNull(row['error_message']),
    }));
  }

  async failureBreakdown(windowSeconds: number, topN = 5): Promise<FailureBreakdown[]> {
    await this.#require();

    const failedInWindow = `j.locked_at is null and j.attempts >= j.max_attempts and j.updated_at > now() - ${SECONDS('$1')}`;

    const errorRows = await this.#db.query<Record<string, unknown>>(
      `select
         j.task_identifier as queue,
         left(j.last_error, 500) as error_message,
         count(*)::int as count,
         min(j.updated_at) as first_at,
         max(j.updated_at) as last_at
       from ${this.#jobs} j
       where ${failedInWindow}
       group by 1, 2
       order by 3 desc`,
      [windowSeconds],
      { maxRows: 5_000 },
    );

    const bucketRows = await this.#db.query<Record<string, unknown>>(
      `select
         j.task_identifier as queue,
         date_trunc('minute', j.updated_at) as bucket_start,
         count(*)::int as count
       from ${this.#jobs} j
       where ${failedInWindow}
       group by 1, 2
       order by 1, 2`,
      [windowSeconds],
      { maxRows: 10_000 },
    );

    const bucketsByQueue = new Map<string, FailureBucket[]>();
    for (const row of bucketRows.rows) {
      const bucketStart = asIsoOrNull(row['bucket_start']);
      if (bucketStart === null) continue;
      const queue = asString(row['queue']);
      const list = bucketsByQueue.get(queue) ?? [];
      list.push({ bucketStart, count: asInt(row['count']) });
      bucketsByQueue.set(queue, list);
    }

    const byQueue = new Map<string, FailureBreakdown>();
    for (const row of errorRows.rows) {
      const queue = asString(row['queue']);
      const count = asInt(row['count']);
      const message = asStringOrNull(row['error_message']) ?? '(no error message recorded)';
      const existing = byQueue.get(queue);

      if (existing === undefined) {
        byQueue.set(queue, {
          queue,
          total: count,
          topErrors: [{ message, count }],
          buckets: bucketsByQueue.get(queue) ?? [],
          firstAt: asIsoOrNull(row['first_at']),
          lastAt: asIsoOrNull(row['last_at']),
        });
        continue;
      }

      byQueue.set(queue, {
        ...existing,
        total: existing.total + count,
        topErrors: [...existing.topErrors, { message, count }]
          .sort((a, b) => b.count - a.count)
          .slice(0, topN),
      });
    }

    return [...byQueue.values()].sort((a, b) => b.total - a.total);
  }

  async stuckJobs(options: StuckJobsOptions): Promise<StuckJob[]> {
    await this.#require();

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.id::text as id,
         j.task_identifier as queue,
         j.locked_at as started_at,
         extract(epoch from (now() - j.locked_at))::int as active_seconds,
         j.locked_by
       from ${this.#jobs} j
       where j.locked_at is not null and j.locked_at < now() - ${SECONDS('$1')}
       order by j.locked_at asc
       limit $2::int`,
      [options.olderThanSeconds, options.limit],
      { maxRows: options.limit },
    );

    return result.rows.map((row) => ({
      id: asString(row['id']),
      queue: asString(row['queue']),
      startedAt: asIsoOrNull(row['started_at']),
      activeSeconds: asInt(row['active_seconds']),
      expireSeconds: null,
      heartbeatAgeSeconds: null,
      heartbeatSeconds: null,
    }));
  }

  async jobDetail(jobId: string): Promise<JobDetail | null> {
    await this.#require();

    const result = await this.#db.query<Record<string, unknown>>(
      `select
         j.id::text as id,
         j.task_identifier as queue,
         ${STATE_EXPR} as state,
         j.created_at,
         j.locked_at as started_at,
         j.updated_at,
         j.run_at as start_after,
         j.attempts::int as retry_count,
         j.max_attempts::int as retry_limit,
         j.last_error,
         j.key
       from ${this.#jobs} j
       where j.id::text = $1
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
      // No completion timestamp: a job that completes is deleted.
      completedAt: null,
      keepUntil: null,
      startAfter: asIsoOrNull(row['start_after']),
      retryCount: asInt(row['retry_count']),
      retryLimit: asIntOrNull(row['retry_limit']),
      expireSeconds: null,
      deadLetter: null,
      policy: null,
      durationSeconds: null,
      output: asStringOrNull(row['last_error']),
      data: null,
    };
  }

  /**
   * Empty by necessity: `_private_known_crontabs` stores identifiers and last
   * execution, but the cron expressions live in the crontab file, so no
   * expectation can be derived from the database alone.
   */
  schedules(): Promise<ScheduleRow[]> {
    return Promise.resolve([]);
  }

  lastFiredAt(): Promise<Map<string, string>> {
    return Promise.resolve(new Map<string, string>());
  }

  duplicateFirings(): Promise<DuplicateFiring[]> {
    return Promise.resolve([]);
  }
}
