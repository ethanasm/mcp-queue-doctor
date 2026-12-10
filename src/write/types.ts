/**
 * The write boundary.
 *
 * Everything the write tools may do to a queue is declared here, per backend,
 * as data a caller can read before acting. pg-boss and graphile-worker do not
 * offer the same operations: graphile has no cancelled state, and neither has
 * a queue-level pause in the database. A backend that cannot do something says
 * so through {@link ActionCapability} and the tool reports that plainly. No
 * action is ever approximated with a different one that merely looks similar.
 */

export type JobAction = 'retry' | 'cancel';
export type WriteAction = JobAction | 'pause';

export interface SupportedCapability {
  readonly supported: true;
  /** Exactly what the action does on this backend, in operator terms. */
  readonly effect: string;
  /** Job states the action accepts. Anything else is reported as ineligible. */
  readonly eligibleStates: readonly string[];
}

export interface UnsupportedCapability {
  readonly supported: false;
  /** Why this backend cannot perform the action. */
  readonly reason: string;
  /** What actually achieves the intent, outside this server. */
  readonly alternatives: readonly string[];
}

export type ActionCapability = SupportedCapability | UnsupportedCapability;

export interface WriteCapabilities {
  readonly retry: ActionCapability;
  readonly cancel: ActionCapability;
  /**
   * Neither supported backend can pause a queue from the database, so the type
   * says so. A future backend that can would widen this deliberately.
   */
  readonly pause: UnsupportedCapability;
}

/** One job as the write path sees it: enough to judge eligibility and to show a human. */
export interface JobRow {
  readonly id: string;
  readonly queue: string;
  readonly state: string;
  readonly attempts: number | null;
  readonly maxAttempts: number | null;
  /** Short excerpt of the last error, for the human reading the confirmation. */
  readonly lastError: string | null;
}

export interface PlannedJob extends JobRow {
  readonly eligible: boolean;
  /** Set when not eligible: why this job will be left alone. */
  readonly reason: string | null;
}

/** Where the write would land. Shown in every confirmation; never includes a password. */
export interface WriteTarget {
  readonly host: string;
  readonly port: string;
  readonly database: string;
  readonly user: string;
  readonly schema: string;
}

/**
 * A fully resolved, not yet executed change. This is what a human confirms,
 * and the executor will apply exactly this or nothing.
 */
export interface WritePlan {
  readonly action: JobAction;
  readonly backend: string;
  readonly target: WriteTarget;
  readonly queue: string;
  /** Ids as the caller supplied them, deduplicated, in order. */
  readonly requestedIds: readonly string[];
  /** Jobs that will change. */
  readonly willChange: readonly PlannedJob[];
  /** Jobs that were found but will be left alone, each with a reason. */
  readonly willSkip: readonly PlannedJob[];
  /** Requested ids that matched no job at all. */
  readonly notFound: readonly string[];
  /** Exactly how many rows the executor must change, or it rolls back. */
  readonly expectedChanges: number;
  readonly effect: string;
  readonly warnings: readonly string[];
  /** One paragraph a human can read and say yes or no to. */
  readonly summary: string;
}

/** Minimal query surface the backends need. Structural so tests can script it. */
export interface SqlExecutor {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly unknown[]; readonly rowCount?: number | null }>;
}

/**
 * A backend's write implementation. Planning and execution are separated so
 * the same eligibility judgment runs twice: once to build the preview, and
 * again under row locks immediately before the write.
 */
export interface WriteBackend {
  readonly name: string;
  readonly schema: string;
  /** Resolved lazily, because pg-boss must probe its dialect first. */
  capabilities(): Promise<WriteCapabilities>;
  /** Validate an id's syntax for this backend, before it reaches SQL. */
  isValidJobId(id: string): boolean;
  /**
   * Read the given jobs. With `lockForUpdate`, rows are locked for the rest of
   * the caller's transaction, so nothing can change between check and write.
   */
  loadJobs(sql: SqlExecutor, ids: readonly string[], lockForUpdate: boolean): Promise<JobRow[]>;
  /** Eligibility of one job for one action, or the reason it is not eligible. */
  judge(action: JobAction, job: JobRow): { eligible: true } | { eligible: false; reason: string };
  /** Extra cautions for a plan, e.g. cancelling a job a worker still holds. */
  warnings(action: JobAction, jobs: readonly JobRow[]): string[];
  /** Perform the write for exactly these ids. Returns the ids actually changed. */
  apply(sql: SqlExecutor, action: JobAction, queue: string, ids: readonly string[]): Promise<string[]>;
}
