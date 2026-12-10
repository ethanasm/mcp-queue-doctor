import { correlate, NullLogProvider, EMPTY_CORRELATION, type LogProvider } from '../logs/types.js';
import type { QueueAdapter } from '../queue/types.js';
import { evaluateSchedules, DEFAULT_GRACE_SECONDS } from '../pgboss/schedule.js';
import { ALL_RULES } from './rules.js';
import {
  DEFAULT_THRESHOLDS,
  SEVERITY_RANK,
  type Finding,
  type Rule,
  type RuleThresholds,
  type Snapshot,
} from './types.js';

export interface CollectOptions {
  /** How far back "recent" reaches, in seconds. */
  readonly windowSeconds: number;
  /** Active duration past which a job is a candidate for being stuck. */
  readonly stuckAfterSeconds: number;
  /** Slack allowed before a cron counts as having missed its slot. */
  readonly scheduleGraceSeconds?: number;
  /**
   * Most recent failures sampled per queue for duration analysis. Per queue,
   * not overall: a shared cap let a storm in one queue push every other queue's
   * failures out of the sample, and expiry-overrun went blind to them.
   */
  readonly failedJobSample?: number;
  /** Optional log backend. Omitted means no correlation is attempted. */
  readonly logProvider?: LogProvider;
  /** Cap on correlated log lines fetched per run. */
  readonly logSample?: number;
}

/**
 * Bounds the whole per-queue sample, so a database with thousands of failing
 * queues still returns a finite snapshot. Rows are small and never shown to the
 * agent wholesale; findings quote at most a handful.
 */
const FAILED_JOB_SAMPLE_CEILING = 5_000;

export const DEFAULT_COLLECT_OPTIONS: CollectOptions = {
  windowSeconds: 24 * 60 * 60,
  stuckAfterSeconds: 2 * 60 * 60,
  scheduleGraceSeconds: DEFAULT_GRACE_SECONDS,
  failedJobSample: 200,
};

/**
 * Gather everything the rules need in one pass.
 *
 * Collection is separated from judgement so the rules stay pure: a snapshot
 * can be captured from a live database, saved, replayed, or hand-written as a
 * fixture, and the findings come out the same either way. That is what makes
 * the incident reconstructions in the test suite meaningful.
 */
export async function collectSnapshot(
  adapter: QueueAdapter,
  options: CollectOptions = DEFAULT_COLLECT_OPTIONS,
): Promise<Snapshot> {
  const probe = await adapter.probeSchema();
  const now = await adapter.now();

  const [queues, failures, stuck, scheduleRows, recentFailedJobs] = await Promise.all([
    adapter.queueOverview({
      windowSeconds: options.windowSeconds,
      stuckAfterSeconds: options.stuckAfterSeconds,
    }),
    adapter.failureBreakdown(options.windowSeconds),
    adapter.stuckJobs({ olderThanSeconds: options.stuckAfterSeconds, limit: 200 }),
    adapter.schedules(),
    adapter.failedJobs({
      windowSeconds: options.windowSeconds,
      perQueueLimit: options.failedJobSample ?? 200,
      limit: FAILED_JOB_SAMPLE_CEILING,
    }),
  ]);

  const scheduledQueues = scheduleRows.map((schedule) => schedule.queue);
  const [lastFired, duplicateFirings] = await Promise.all([
    adapter.lastFiredAt(scheduledQueues),
    adapter.duplicateFirings(scheduledQueues, options.windowSeconds),
  ]);

  // Correlation is best-effort by construction: a log backend that is down
  // must never turn a working diagnosis into a failed one.
  const logProvider = options.logProvider ?? new NullLogProvider();
  let logs = EMPTY_CORRELATION;
  if (logProvider.configured) {
    const operatorQueueNames = queues.filter((q) => !q.internal).map((q) => q.queue);
    const fetched = await logProvider.fetchQueueLogs({
      queues: operatorQueueNames,
      windowSeconds: options.windowSeconds,
      limit: options.logSample ?? 500,
    });
    logs = correlate(logProvider, fetched);
  }

  const schedules = evaluateSchedules({
    schedules: scheduleRows,
    lastFired,
    now,
    ...(options.scheduleGraceSeconds === undefined
      ? {}
      : { graceSeconds: options.scheduleGraceSeconds }),
  });

  return {
    now: now.toISOString(),
    windowSeconds: options.windowSeconds,
    stuckAfterSeconds: options.stuckAfterSeconds,
    probe,
    queues,
    failures,
    stuck,
    schedules,
    duplicateFirings,
    recentFailedJobs,
    logs,
  };
}

export interface DiagnoseResult {
  readonly findings: readonly Finding[];
  readonly summary: {
    readonly critical: number;
    readonly warning: number;
    readonly info: number;
    readonly healthy: boolean;
    readonly headline: string;
  };
}

/**
 * Run every rule and rank what they found.
 *
 * Ordering is severity first, then queue name — an agent reading top-down
 * should meet the thing most likely to be an outage before the informational
 * notes.
 */
export function diagnose(
  snapshot: Snapshot,
  thresholds: RuleThresholds = DEFAULT_THRESHOLDS,
  rules: readonly Rule[] = ALL_RULES,
): DiagnoseResult {
  const findings = rules
    .flatMap((rule) => rule(snapshot, thresholds))
    .sort((a, b) => {
      const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (bySeverity !== 0) return bySeverity;
      return (a.queue ?? '').localeCompare(b.queue ?? '');
    });

  const critical = findings.filter((finding) => finding.severity === 'critical').length;
  const warning = findings.filter((finding) => finding.severity === 'warning').length;
  const info = findings.filter((finding) => finding.severity === 'info').length;

  return {
    findings,
    summary: {
      critical,
      warning,
      info,
      // "Healthy" deliberately ignores info findings: they exist to prevent
      // misreadings, not to report breakage.
      healthy: critical === 0 && warning === 0,
      headline: headlineFor(snapshot, findings, critical, warning, info),
    },
  };
}

function headlineFor(
  snapshot: Snapshot,
  findings: readonly Finding[],
  critical: number,
  warning: number,
  info: number,
): string {
  const window = Math.round(snapshot.windowSeconds / 3600);

  if (critical === 0 && warning === 0) {
    const note = info > 0 ? ` ${info} informational note(s).` : '';
    return `No problems found across ${snapshot.queues.length} queue(s) in the last ${window}h.${note}`;
  }

  const worst = findings[0];
  const counts = [
    critical > 0 ? `${critical} critical` : null,
    warning > 0 ? `${warning} warning` : null,
    info > 0 ? `${info} info` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(', ');

  return `${counts}. Most urgent: ${worst?.title ?? 'unknown'}.`;
}
