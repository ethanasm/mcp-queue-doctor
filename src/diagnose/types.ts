import type { LogCorrelation } from '../logs/types.js';
import type {
  DuplicateFiring,
  FailedJob,
  FailureBreakdown,
  QueueSummary,
  ScheduleStatus,
  SchemaProbe,
  StuckJob,
} from '../pgboss/types.js';

export type Severity = 'critical' | 'warning' | 'info';

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

/**
 * How much damage a recovery step can do if the diagnosis turns out to be
 * wrong. Steps are always presented safest-first, because the common failure
 * mode in an incident is reaching for the most drastic option first.
 */
export type Safety = 'safe' | 'caution' | 'dangerous';

export interface RecoveryStep {
  readonly action: string;
  readonly safety: Safety;
  /** A concrete command or query, where one exists. */
  readonly command?: string;
}

/**
 * A single diagnosis.
 *
 * `evidence` is the data the rule actually fired on — not a restatement of the
 * conclusion. It is what lets a reader check the reasoning rather than trust
 * it, which is the whole difference between this and a dashboard that says
 * "3 failed".
 */
export interface Finding {
  readonly rule: string;
  readonly severity: Severity;
  readonly title: string;
  readonly queue: string | null;
  /** What is happening and why, in terms an operator can act on. */
  readonly explanation: string;
  readonly evidence: Record<string, unknown>;
  readonly recovery: readonly RecoveryStep[];
}

/**
 * Everything the rules are allowed to see.
 *
 * Rules are pure functions of this object. No rule opens a database
 * connection, which is what makes each one testable against a reconstruction
 * of the incident that motivated it.
 */
export interface Snapshot {
  readonly now: string;
  readonly windowSeconds: number;
  readonly stuckAfterSeconds: number;
  readonly probe: SchemaProbe;
  readonly queues: readonly QueueSummary[];
  readonly failures: readonly FailureBreakdown[];
  readonly stuck: readonly StuckJob[];
  readonly schedules: readonly ScheduleStatus[];
  readonly duplicateFirings: readonly DuplicateFiring[];
  readonly recentFailedJobs: readonly FailedJob[];
  /** Application logs correlated to queues, when a provider is configured. */
  readonly logs: LogCorrelation;
}

export interface RuleThresholds {
  /** Failures in a queue before a burst counts as a storm. */
  readonly stormMinFailures: number;
  /** Share of failures one error must account for to call it dominant. */
  readonly stormDominantShare: number;
  /** Failures in a single minute that mark a burst rather than a trickle. */
  readonly stormPeakPerMinute: number;
  /** Failure count above which a storm is critical rather than a warning. */
  readonly stormCriticalFailures: number;
  /** Fraction of expiry a job must reach to look killed rather than failed. */
  readonly expiryProximity: number;
  /** Jobs clustered at expiry before it is a pattern rather than a coincidence. */
  readonly expiryMinJobs: number;
  /** Multiple of the heartbeat interval before a worker counts as gone. */
  readonly heartbeatMissedMultiplier: number;
  /** Lateness beyond which a missed schedule is critical. */
  readonly missedScheduleCriticalSeconds: number;
  /** Extra stale failed rows before the retention mismatch is worth flagging. */
  readonly retentionMismatchMin: number;
  /** Ticks with duplicate firings before duplicate registration is suspected. */
  readonly duplicateTickMin: number;
  /** Age at which a registered but empty queue is worth mentioning. */
  readonly idleQueueSeconds: number;
  /** Correlated log lines attached to a finding as evidence. */
  readonly correlatedLogSample: number;
}

export const DEFAULT_THRESHOLDS: RuleThresholds = {
  // Tuned to the same instinct as the health check this is extracted from:
  // anything that pages must be worth waking up for, or people stop reading.
  stormMinFailures: 20,
  stormDominantShare: 0.5,
  stormPeakPerMinute: 5,
  stormCriticalFailures: 100,
  expiryProximity: 0.95,
  expiryMinJobs: 3,
  heartbeatMissedMultiplier: 3,
  missedScheduleCriticalSeconds: 24 * 60 * 60,
  retentionMismatchMin: 5,
  duplicateTickMin: 2,
  idleQueueSeconds: 7 * 24 * 60 * 60,
  correlatedLogSample: 5,
};

export type Rule = (snapshot: Snapshot, thresholds: RuleThresholds) => Finding[];
