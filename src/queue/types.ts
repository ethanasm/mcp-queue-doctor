/**
 * The adapter boundary.
 *
 * Diagnosis rules read these shapes, never pg-boss SQL. That separation is
 * what keeps queue-specific schema knowledge confined to `dialect.ts` and
 * `queries.ts`, and it is why the rules can be unit-tested as pure functions
 * over fixtures with no database anywhere near them.
 */

export interface DialectReport {
  readonly id: string;
  readonly label: string;
  readonly supported: boolean;
  /**
   * True when the observed schema version is one the dialect has actually been
   * checked against, rather than merely shape-compatible.
   */
  readonly versionVerified: boolean;
  readonly verifiedAgainst: readonly { schemaVersion: number; release: string }[];
}

/**
 * What a backend can actually answer.
 *
 * Backends do not merely name their columns differently — they model work
 * differently. graphile-worker deletes a job on success, so "how many
 * completed in the last day" has no answer there at any price; pg-boss keeps
 * it under retention, so it does. Rules consult these flags and stay silent
 * where the data cannot exist, rather than reporting a zero that reads like a
 * measurement.
 */
export interface QueueCapabilities {
  /** Finished jobs are retained, so windowed completion/failure counts mean something. */
  readonly retainsFinishedJobs: boolean;
  /** Per-job expiry is recorded, so jobs killed at the limit can be identified. */
  readonly jobExpiry: boolean;
  /** Worker heartbeats are recorded, so an abandoned job is distinguishable from a slow one. */
  readonly heartbeats: boolean;
  /** Cron schedules are introspectable. */
  readonly schedules: boolean;
  /** Per-queue configuration (expiry, retention, retry limit) is readable. */
  readonly queueConfig: boolean;
  /** Individual firings persist as rows, so duplicate cron registration is detectable. */
  readonly firingHistory: boolean;
}

export interface SchemaProbe {
  /** Queue system this probe describes, e.g. `pg-boss` or `graphile-worker`. */
  readonly backend: string;
  readonly capabilities: QueueCapabilities;
  readonly schema: string;
  readonly tables: readonly string[];
  /** Integer from the pg-boss `version` table. Reported, never branched on. */
  readonly schemaVersion: number | null;
  /** The matched dialect, or null when nothing matched. */
  readonly dialect: DialectReport | null;
  /** Optional job columns present, by logical name. */
  readonly features: readonly string[];
  readonly hasQueueTable: boolean;
  readonly hasScheduleTable: boolean;
  readonly supported: boolean;
  /** Human-readable verdict — always populated, including on success. */
  readonly reason: string;
  /** Reduced-capability warnings that do not block use. */
  readonly limitations: readonly string[];
}

export interface QueueConfig {
  readonly queue: string;
  readonly policy: string | null;
  readonly retryLimit: number | null;
  /** Seconds a job may stay active before pg-boss reclaims it. */
  readonly expireSeconds: number | null;
  /**
   * Seconds finished rows are kept before deletion: pg-boss's
   * deleteAfterSeconds (`deletion_seconds`, default 7 days). Not its
   * retentionSeconds, which is how long an unstarted job may wait.
   */
  readonly deleteAfterSeconds: number | null;
  readonly deadLetter: string | null;
  /** When the queue was registered — distinguishes "new" from "abandoned". */
  readonly createdAt: string | null;
}

export interface QueueSummary {
  readonly queue: string;
  readonly created: number;
  readonly retry: number;
  readonly active: number;
  readonly stuckActive: number;
  readonly completedInWindow: number;
  readonly failedInWindow: number;
  readonly cancelledInWindow: number;
  /** Every row currently in the job table for this queue, any state. */
  readonly totalRows: number;
  /**
   * Rows in `failed` state regardless of when they failed. Reported alongside
   * `failedInWindow` because the two disagreeing is itself a diagnosis — see
   * the retention-window rule.
   */
  readonly failedAllTime: number;
  readonly oldestActiveAgeSeconds: number | null;
  readonly newestCreatedAt: string | null;
  readonly config: QueueConfig | null;
  /** pg-boss's own bookkeeping queue rather than the operator's. */
  readonly internal: boolean;
}

export interface FailedJob {
  readonly id: string;
  readonly queue: string;
  readonly createdAt: string | null;
  readonly startedAt: string | null;
  readonly failedAt: string | null;
  readonly retryCount: number;
  readonly retryLimit: number | null;
  readonly durationSeconds: number | null;
  /** Best-effort message pulled from the job's output payload. */
  readonly errorMessage: string | null;
}

export interface StuckJob {
  readonly id: string;
  readonly queue: string;
  readonly startedAt: string | null;
  readonly activeSeconds: number;
  /** Configured expiry for the job, when the schema records one. */
  readonly expireSeconds: number | null;
  /** Seconds since the worker last checked in, when heartbeats are supported. */
  readonly heartbeatAgeSeconds: number | null;
  readonly heartbeatSeconds: number | null;
}

export interface JobDetail {
  readonly id: string;
  readonly queue: string;
  readonly state: string;
  readonly createdAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly keepUntil: string | null;
  readonly startAfter: string | null;
  readonly retryCount: number;
  readonly retryLimit: number | null;
  readonly expireSeconds: number | null;
  readonly deadLetter: string | null;
  readonly policy: string | null;
  readonly durationSeconds: number | null;
  readonly output: unknown;
  readonly data: unknown;
}

export interface ScheduleRow {
  readonly queue: string;
  readonly key: string | null;
  readonly cron: string;
  readonly timezone: string;
  readonly updatedAt: string | null;
  /**
   * When the schedule was registered. Load-bearing: a schedule created after
   * its last expected tick cannot have missed it, and without this every newly
   * added cron reports as missing on its first day.
   */
  readonly createdAt: string | null;
}

export interface ScheduleStatus extends ScheduleRow {
  /** Most recent firing observed in the job table. */
  readonly lastFiredAt: string | null;
  /** Previous firing the cron expression implies, before `now`. */
  readonly expectedPreviousAt: string | null;
  readonly nextExpectedAt: string | null;
  /** How late the latest firing is against the expectation, in seconds. */
  readonly latenessSeconds: number | null;
  readonly missed: boolean;
  /** Set when the verdict was suppressed because the schedule is too new. */
  readonly tooNewToJudge: boolean;
  /** Set when the cron expression could not be parsed. */
  readonly cronError: string | null;
}

/** A firing count bucketed by time, used to tell a storm from a trickle. */
export interface FailureBucket {
  readonly bucketStart: string;
  readonly count: number;
}

export interface FailureBreakdown {
  readonly queue: string;
  readonly total: number;
  /** Most common error messages, most frequent first. */
  readonly topErrors: readonly { message: string; count: number }[];
  readonly buckets: readonly FailureBucket[];
  readonly firstAt: string | null;
  readonly lastAt: string | null;
}

/** Duplicate cron firings: the same queue enqueued twice for one tick. */
export interface DuplicateFiring {
  readonly queue: string;
  readonly firedAt: string;
  readonly count: number;
}

export interface QueueActivity {
  readonly queue: string;
  /** Newest row of any state, i.e. when this queue last received work. */
  readonly lastEnqueuedAt: string | null;
  readonly lastCompletedAt: string | null;
  readonly totalRows: number;
}

export interface QueueOverviewOptions {
  readonly windowSeconds: number;
  readonly stuckAfterSeconds: number;
}

export interface FailedJobsOptions {
  readonly windowSeconds: number;
  readonly queue?: string | undefined;
  readonly limit: number;
  /**
   * Keep at most this many of each queue's most recent failures. Without it the
   * newest `limit` failures win across all queues, so one storm can crowd every
   * other queue out of the sample.
   */
  readonly perQueueLimit?: number | undefined;
}

export interface StuckJobsOptions {
  readonly olderThanSeconds: number;
  readonly limit: number;
}

/**
 * The contract the diagnosis engine reads through.
 *
 * Two implementations exist (pg-boss and graphile-worker) and they share no
 * SQL — which is the point. A method whose data the backend cannot provide
 * returns empty, and the matching capability flag says why.
 */
export interface QueueAdapter {
  readonly name: string;
  probeSchema(): Promise<SchemaProbe>;
  now(): Promise<Date>;
  queueConfigs(): Promise<QueueConfig[]>;
  queueOverview(options: QueueOverviewOptions): Promise<QueueSummary[]>;
  failedJobs(options: FailedJobsOptions): Promise<FailedJob[]>;
  failureBreakdown(windowSeconds: number, topN?: number): Promise<FailureBreakdown[]>;
  stuckJobs(options: StuckJobsOptions): Promise<StuckJob[]>;
  jobDetail(jobId: string): Promise<JobDetail | null>;
  schedules(): Promise<ScheduleRow[]>;
  lastFiredAt(queues: readonly string[]): Promise<Map<string, string>>;
  duplicateFirings(
    queues: readonly string[],
    windowSeconds: number,
    limit?: number,
  ): Promise<DuplicateFiring[]>;
}
