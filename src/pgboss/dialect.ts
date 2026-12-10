/**
 * Versioned pg-boss schema dialects.
 *
 * pg-boss's tables are not a stable API. Across major versions it has renamed
 * every timestamp column (`createdon` → `created_on`), dropped a whole table
 * (`archive`, removed in v11), changed a duration from an interval to an
 * integer (`expire_in` → `expire_seconds`), partitioned the job table, and
 * added columns (`heartbeat_on`) that materially change what can be
 * diagnosed. Any tool that hard-codes one shape is a tool that breaks on the
 * next upgrade — silently, if it is unlucky, which is how the production
 * health check this server is extracted from spent weeks reporting a
 * confident, wrong answer.
 *
 * So schema knowledge lives here as data, not as SQL scattered through the
 * codebase:
 *
 * - Every physical relation and column name is declared in a dialect.
 * - Query builders take a resolved dialect and emit identifiers from it,
 *   so supporting a new pg-boss layout is an edit to this file.
 * - Dialects are matched on **observed shape**, not on the version integer.
 *   pg-boss's release→schema-version mapping is not published as a contract,
 *   and a guessed mapping would reintroduce exactly the failure the whole
 *   design is guarding against. The version integer is recorded, reported,
 *   and used to say "this is newer than anything we have verified" — but it
 *   never decides which SQL runs.
 * - Optional columns are *feature-detected*, so a dialect degrades to a
 *   narrower diagnosis instead of failing when a column is absent.
 */

/** Logical names for the job columns this server reads. */
export const JOB_COLUMN_KEYS = [
  'id',
  'name',
  'state',
  'priority',
  'data',
  'output',
  'createdOn',
  'startedOn',
  'completedOn',
  'keepUntil',
  'startAfter',
  'retryCount',
  'retryLimit',
  'expireSeconds',
  'deadLetter',
  'policy',
  'heartbeatOn',
  'heartbeatSeconds',
  'singletonKey',
] as const;

export type JobColumnKey = (typeof JOB_COLUMN_KEYS)[number];

export const QUEUE_COLUMN_KEYS = [
  'name',
  'policy',
  'retryLimit',
  'expireSeconds',
  'deleteAfterSeconds',
  'deadLetter',
  'createdOn',
] as const;

export type QueueColumnKey = (typeof QUEUE_COLUMN_KEYS)[number];

export const SCHEDULE_COLUMN_KEYS = [
  'name',
  'key',
  'cron',
  'timezone',
  'createdOn',
  'updatedOn',
] as const;

export type ScheduleColumnKey = (typeof SCHEDULE_COLUMN_KEYS)[number];

/**
 * Job states. Recent pg-boss models these as an enum; earlier versions used
 * text. The literal values have been stable, so they are shared rather than
 * per-dialect — but they live here so a future divergence has an obvious home.
 */
export const JOB_STATES = {
  created: 'created',
  retry: 'retry',
  active: 'active',
  completed: 'completed',
  cancelled: 'cancelled',
  failed: 'failed',
} as const;

export type JobState = keyof typeof JOB_STATES;

/** States that mean the job is finished and will not run again. */
export const TERMINAL_STATES: readonly JobState[] = ['completed', 'cancelled', 'failed'];
/** States that mean the job is waiting to run. */
export const PENDING_STATES: readonly JobState[] = ['created', 'retry'];

export interface DialectSpec {
  readonly id: string;
  readonly label: string;
  /** Whether this server can actually diagnose this layout. */
  readonly supported: boolean;
  /** Populated for recognised-but-unsupported layouts. */
  readonly unsupportedReason?: string;
  /** Physical relation names by logical role. */
  readonly relations: {
    readonly job: string;
    readonly queue?: string;
    readonly schedule?: string;
    readonly version?: string;
  };
  /**
   * Relations whose presence rules this dialect out. This is how an older
   * installation is told apart from a modern one that shares column names.
   */
  readonly disqualifyingRelations?: readonly string[];
  /**
   * Relations that must be present for this dialect to match. The mirror of
   * `disqualifyingRelations`, and what lets the v10 layout be identified
   * positively rather than by elimination.
   */
  readonly requiredRelations?: readonly string[];
  /** Logical → physical column names on the job relation. */
  readonly jobColumns: Partial<Record<JobColumnKey, string>>;
  /**
   * Columns that must all be present for this dialect to match. Kept to the
   * smallest set that identifies the layout — a point release adding or
   * removing an incidental column must not stop the dialect matching.
   */
  readonly identifyingJobColumns: readonly JobColumnKey[];
  readonly queueColumns?: Partial<Record<QueueColumnKey, string>>;
  readonly scheduleColumns?: Partial<Record<ScheduleColumnKey, string>>;
  /**
   * Prefix pg-boss uses for its own bookkeeping queues (e.g. `__pgboss__send-it`).
   * Diagnosis excludes them by default: they are not the operator's queues, and
   * a "this queue has gone silent" finding about pg-boss's internals is noise
   * that teaches people to ignore the tool.
   */
  readonly internalQueuePrefix?: string;
  /**
   * Schema versions (`<schema>.version.version`) this dialect has actually
   * been checked against, with the pg-boss release it came from. Used to tell
   * a verified match from a shape-based guess in the probe output — never to
   * select the dialect.
   */
  readonly verifiedAgainst: readonly { readonly schemaVersion: number; readonly release: string }[];
}

/**
 * pg-boss v11 and newer: snake_case columns, one partitioned `job` table with
 * retention in place of an archive table, `expire_seconds` as an integer, a
 * `queue` table carrying per-queue configuration, and `schedule` holding cron
 * definitions.
 *
 * Verified by booting pg-boss 11.1.2 (schema 26) and 12.27.0 (schema 37) and
 * reading `information_schema` — see `test/integration/`.
 *
 * The floor is v11, not v10, and that correction came from actually running
 * v10: it still has an `archive` table and still uses an `expire_in` interval.
 * The original guess of "v10 removed the archive table" was wrong, which is
 * the entire argument for matching on observed shape rather than on a
 * remembered version boundary.
 */
export const PGBOSS_MODERN: DialectSpec = {
  id: 'pgboss-v11plus',
  label: 'pg-boss v11+ (single-table, snake_case, expire_seconds)',
  supported: true,
  relations: { job: 'job', queue: 'queue', schedule: 'schedule', version: 'version' },
  disqualifyingRelations: ['archive'],
  jobColumns: {
    id: 'id',
    name: 'name',
    state: 'state',
    priority: 'priority',
    data: 'data',
    output: 'output',
    createdOn: 'created_on',
    startedOn: 'started_on',
    completedOn: 'completed_on',
    keepUntil: 'keep_until',
    startAfter: 'start_after',
    retryCount: 'retry_count',
    retryLimit: 'retry_limit',
    expireSeconds: 'expire_seconds',
    deadLetter: 'dead_letter',
    policy: 'policy',
    heartbeatOn: 'heartbeat_on',
    heartbeatSeconds: 'heartbeat_seconds',
    singletonKey: 'singleton_key',
  },
  identifyingJobColumns: ['name', 'state', 'createdOn', 'completedOn', 'startedOn'],
  queueColumns: {
    name: 'name',
    policy: 'policy',
    retryLimit: 'retry_limit',
    expireSeconds: 'expire_seconds',
    deleteAfterSeconds: 'deletion_seconds',
    deadLetter: 'dead_letter',
    createdOn: 'created_on',
  },
  scheduleColumns: {
    name: 'name',
    key: 'key',
    cron: 'cron',
    timezone: 'timezone',
    createdOn: 'created_on',
    updatedOn: 'updated_on',
  },
  internalQueuePrefix: '__pgboss__',
  verifiedAgainst: [
    { schemaVersion: 26, release: '11.1.2' },
    { schemaVersion: 37, release: '12.27.0' },
  ],
};

/**
 * pg-boss v10: snake_case columns like the modern layout, but it still keeps
 * finished jobs in a separate `archive` table and still expresses expiry as an
 * `expire_in` interval rather than `expire_seconds`.
 *
 * Recognised and refused. Every query here reads the job table alone, so on
 * v10 a "failures in the last 24h" answer would silently omit everything
 * pg-boss had already archived — and v10 archives completed jobs after 12
 * hours by default. A confidently incomplete answer is the failure mode this
 * whole project exists to avoid.
 *
 * Verified against pg-boss 10.4.2 (schema 24).
 */
export const PGBOSS_V10: DialectSpec = {
  id: 'pgboss-v10',
  label: 'pg-boss v10 (snake_case, separate archive table)',
  supported: false,
  unsupportedReason:
    'pg-boss v10 still moves finished jobs into a separate archive table, so diagnosing the job table ' +
    'alone would silently miss every already-archived job — and v10 archives completed jobs after 12 ' +
    'hours by default. Upgrade to v11+, where retention keeps finished rows in the job table.',
  relations: { job: 'job', queue: 'queue', schedule: 'schedule', version: 'version' },
  requiredRelations: ['archive'],
  jobColumns: {
    id: 'id',
    name: 'name',
    state: 'state',
    priority: 'priority',
    data: 'data',
    output: 'output',
    createdOn: 'created_on',
    startedOn: 'started_on',
    completedOn: 'completed_on',
    keepUntil: 'keep_until',
    startAfter: 'start_after',
    retryCount: 'retry_count',
    retryLimit: 'retry_limit',
    deadLetter: 'dead_letter',
    policy: 'policy',
    singletonKey: 'singleton_key',
    // Note: v10 has `expire_in` (an interval), not `expire_seconds`. It is
    // deliberately not mapped — the logical column means "seconds", and an
    // interval is a different type that no query here could consume.
  },
  identifyingJobColumns: ['name', 'state', 'createdOn', 'completedOn', 'startedOn'],
  internalQueuePrefix: '__pgboss__',
  verifiedAgainst: [{ schemaVersion: 24, release: '10.4.2' }],
};

/**
 * pg-boss v9 and earlier: concatenated lowercase column names
 * (`createdon`, `completedon`) and a separate `archive` table.
 *
 * Recognised deliberately, and refused, for the same reason as v10 plus the
 * column names being different throughout. Naming the layout precisely beats
 * reporting a vague "unknown schema" that leaves the operator nowhere to go.
 */
export const PGBOSS_LEGACY: DialectSpec = {
  id: 'pgboss-v9',
  label: 'pg-boss v9 and earlier (two-table, concatenated column names)',
  supported: false,
  unsupportedReason:
    'This is the pre-v10 two-table layout: finished jobs are moved to a separate archive table, so ' +
    'any diagnosis run against the job table alone would silently miss them. Upgrade to pg-boss v10+ ' +
    'or pin an older release of this server if one ever supports it.',
  relations: { job: 'job', schedule: 'schedule', version: 'version' },
  jobColumns: {
    id: 'id',
    name: 'name',
    state: 'state',
    createdOn: 'createdon',
    startedOn: 'startedon',
    completedOn: 'completedon',
    keepUntil: 'keepuntil',
    startAfter: 'startafter',
    retryCount: 'retrycount',
    retryLimit: 'retrylimit',
    singletonKey: 'singletonkey',
  },
  identifyingJobColumns: ['name', 'state', 'createdOn', 'completedOn'],
  verifiedAgainst: [],
};

/**
 * Match order. The modern dialect is tried first because it is the only
 * supported one; the legacy entry exists to produce a good error message.
 */
export const DIALECTS: readonly DialectSpec[] = [PGBOSS_MODERN, PGBOSS_V10, PGBOSS_LEGACY];

export interface ObservedSchema {
  /** Relation names present in the target schema. */
  readonly relations: ReadonlySet<string>;
  /** Physical column names present on the job relation. */
  readonly jobColumns: ReadonlySet<string>;
}

export interface DialectMatch {
  readonly dialect: DialectSpec;
  /** Optional logical columns that are actually present. */
  readonly features: ReadonlySet<JobColumnKey>;
  readonly hasQueueTable: boolean;
  readonly hasScheduleTable: boolean;
}

/**
 * Pick the dialect whose declared shape the database actually has.
 *
 * Returns `null` when nothing matches, which the probe turns into an
 * unsupported verdict that lists what was found — a wrong diagnosis being
 * strictly worse than a refusal.
 */
export function selectDialect(observed: ObservedSchema): DialectMatch | null {
  for (const dialect of DIALECTS) {
    if (!observed.relations.has(dialect.relations.job)) continue;

    const disqualified = (dialect.disqualifyingRelations ?? []).some((relation) =>
      observed.relations.has(relation),
    );
    if (disqualified) continue;

    const missingRequired = (dialect.requiredRelations ?? []).some(
      (relation) => !observed.relations.has(relation),
    );
    if (missingRequired) continue;

    const identified = dialect.identifyingJobColumns.every((key) => {
      const physical = dialect.jobColumns[key];
      return physical !== undefined && observed.jobColumns.has(physical);
    });
    if (!identified) continue;

    const features = new Set<JobColumnKey>();
    for (const key of JOB_COLUMN_KEYS) {
      const physical = dialect.jobColumns[key];
      if (physical !== undefined && observed.jobColumns.has(physical)) features.add(key);
    }

    return {
      dialect,
      features,
      hasQueueTable:
        dialect.relations.queue !== undefined && observed.relations.has(dialect.relations.queue),
      hasScheduleTable:
        dialect.relations.schedule !== undefined &&
        observed.relations.has(dialect.relations.schedule),
    };
  }

  return null;
}

/** Whether this exact schema version has been checked against the dialect. */
export function isVerifiedVersion(dialect: DialectSpec, schemaVersion: number | null): boolean {
  if (schemaVersion === null) return false;
  return dialect.verifiedAgainst.some((entry) => entry.schemaVersion === schemaVersion);
}

/**
 * Highest schema version this dialect has been verified against, or null when
 * it has never been pinned to one.
 */
export function highestVerifiedVersion(dialect: DialectSpec): number | null {
  if (dialect.verifiedAgainst.length === 0) return null;
  return Math.max(...dialect.verifiedAgainst.map((entry) => entry.schemaVersion));
}

/** Whether a queue is pg-boss's own bookkeeping rather than the operator's. */
export function isInternalQueue(dialect: DialectSpec, queue: string): boolean {
  const prefix = dialect.internalQueuePrefix;
  return prefix !== undefined && queue.startsWith(prefix);
}
