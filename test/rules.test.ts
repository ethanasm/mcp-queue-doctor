import { describe, expect, it } from 'vitest';

import { diagnose } from '../src/diagnose/engine.js';
import {
  deadQueueRule,
  duplicateRegistrationRule,
  expiryOverrunRule,
  missedScheduleRule,
  retentionWindowRule,
  retryStormRule,
  stuckJobsRule,
} from '../src/diagnose/rules.js';
import { DEFAULT_THRESHOLDS } from '../src/diagnose/types.js';
import {
  FULL_CAPABILITIES,
  evenBuckets,
  failedJob,
  failureBreakdown,
  isoAgo,
  queueConfig,
  queueSummary,
  scheduleStatus,
  schemaProbe,
  snapshot,
  stuckJob,
} from './fixtures.js';

const T = DEFAULT_THRESHOLDS;

/**
 * Each block below reconstructs the incident the rule exists for, plus the
 * healthy shape it must not fire on. A rule that cannot tell its own incident
 * apart from ordinary noise is not worth shipping.
 */

describe('retry-storm', () => {
  const storm = snapshot({
    queues: [queueSummary({ queue: 'enrichment/corpus-fill' })],
    failures: [
      failureBreakdown({
        queue: 'enrichment/corpus-fill',
        total: 140,
        topErrors: [
          { message: 'HTTP 429 Too Many Requests (daily quota exceeded)', count: 128 },
          { message: 'TypeError: cannot read tracks of undefined', count: 12 },
        ],
        buckets: evenBuckets(140, 50),
        firstAt: isoAgo(7200),
        lastAt: isoAgo(7040),
      }),
    ],
  });

  it('fires on a dense burst dominated by one error', () => {
    const [finding] = retryStormRule(storm, T);

    expect(finding).toBeDefined();
    expect(finding?.rule).toBe('retry-storm');
    expect(finding?.severity).toBe('critical');
    expect(finding?.queue).toBe('enrichment/corpus-fill');
  });

  it('classifies the upstream rate limit and advises against a bulk retry', () => {
    const [finding] = retryStormRule(storm, T);

    expect(finding?.evidence['classifiedAs']).toBe('rate_limit');
    const dangerous = finding?.recovery.filter((step) => step.safety === 'dangerous') ?? [];
    expect(dangerous.some((step) => /bulk-retry/i.test(step.action))).toBe(true);
    // Safest step must come first — the ordering is the advice.
    expect(finding?.recovery[0]?.safety).toBe('safe');
  });

  it('carries the evidence it fired on rather than restating the conclusion', () => {
    const [finding] = retryStormRule(storm, T);

    expect(finding?.evidence['totalFailures']).toBe(140);
    expect(finding?.evidence['peakFailuresPerMinute']).toBe(50);
    expect(finding?.evidence['dominantSharePct']).toBe(91);
  });

  it('ignores failures spread thinly over the window', () => {
    const trickle = snapshot({
      queues: [queueSummary({ queue: 'app/queue' })],
      failures: [
        failureBreakdown({
          queue: 'app/queue',
          total: 24,
          topErrors: [{ message: 'HTTP 429', count: 24 }],
          buckets: evenBuckets(24, 1),
          firstAt: isoAgo(7200),
          lastAt: isoAgo(5760),
        }),
      ],
    });

    expect(retryStormRule(trickle, T)).toHaveLength(0);
  });

  it('ignores a burst with no dominant error — that is many faults, not one', () => {
    const mixed = snapshot({
      queues: [queueSummary({ queue: 'app/queue' })],
      failures: [
        failureBreakdown({
          queue: 'app/queue',
          total: 60,
          topErrors: [
            { message: 'error a', count: 20 },
            { message: 'error b', count: 20 },
            { message: 'error c', count: 20 },
          ],
          buckets: evenBuckets(60, 30),
          firstAt: isoAgo(7200),
          lastAt: isoAgo(7080),
        }),
      ],
    });

    expect(retryStormRule(mixed, T)).toHaveLength(0);
  });

  it('ignores pg-boss internal queues', () => {
    const internal = snapshot({
      queues: [queueSummary({ queue: '__pgboss__send-it', internal: true })],
      failures: [
        failureBreakdown({
          queue: '__pgboss__send-it',
          total: 200,
          topErrors: [{ message: 'HTTP 429', count: 200 }],
          buckets: evenBuckets(200, 100),
          firstAt: isoAgo(7200),
          lastAt: isoAgo(7080),
        }),
      ],
    });

    expect(retryStormRule(internal, T)).toHaveLength(0);
  });
});

describe('expiry-overrun', () => {
  const atExpiry = snapshot({
    queues: [
      queueSummary({
        queue: 'enrichment/album-fill',
        config: queueConfig({ queue: 'enrichment/album-fill', expireSeconds: 1800 }),
      }),
    ],
    recentFailedJobs: Array.from({ length: 6 }, (_, i) =>
      failedJob({
        id: `job-${i}`,
        queue: 'enrichment/album-fill',
        durationSeconds: 1795 - i,
      }),
    ),
  });

  it('fires when failure durations cluster at the configured expiry', () => {
    const [finding] = expiryOverrunRule(atExpiry, T);

    expect(finding?.rule).toBe('expiry-overrun');
    expect(finding?.evidence['expireSeconds']).toBe(1800);
    expect(finding?.evidence['jobsAtExpiry']).toBe(6);
  });

  it('explains that the jobs are killed rather than erroring', () => {
    const [finding] = expiryOverrunRule(atExpiry, T);

    expect(finding?.explanation).toMatch(/reclaiming them mid-flight|being cut off/);
    // The first recommendation is the durable fix, not raising the limit.
    expect(finding?.recovery[0]?.action).toMatch(/wall-clock budget/i);
  });

  it('does not fire when durations are varied — that is a real error', () => {
    const varied = snapshot({
      queues: atExpiry.queues,
      recentFailedJobs: [
        failedJob({ queue: 'enrichment/album-fill', durationSeconds: 3 }),
        failedJob({ queue: 'enrichment/album-fill', durationSeconds: 91 }),
        failedJob({ queue: 'enrichment/album-fill', durationSeconds: 12 }),
        failedJob({ queue: 'enrichment/album-fill', durationSeconds: 400 }),
      ],
    });

    expect(expiryOverrunRule(varied, T)).toHaveLength(0);
  });

  it('cannot fire without a known expiry', () => {
    const noConfig = snapshot({
      queues: [
        queueSummary({
          queue: 'enrichment/album-fill',
          config: queueConfig({ queue: 'enrichment/album-fill', expireSeconds: null }),
        }),
      ],
      recentFailedJobs: atExpiry.recentFailedJobs,
    });

    expect(expiryOverrunRule(noConfig, T)).toHaveLength(0);
  });
});

describe('stuck-jobs', () => {
  it('treats a stale heartbeat as an abandoned worker, and says so', () => {
    const abandoned = snapshot({
      queues: [queueSummary({ queue: 'media/resize' })],
      stuck: [
        stuckJob({
          queue: 'media/resize',
          activeSeconds: 4 * 3600,
          heartbeatAgeSeconds: 3 * 3600,
          heartbeatSeconds: 60,
        }),
      ],
    });

    const [finding] = stuckJobsRule(abandoned, T);

    expect(finding?.severity).toBe('critical');
    expect(finding?.explanation).toMatch(/stopped sending heartbeats/);
    expect(finding?.evidence['heartbeatAbandoned']).toBe(1);
  });

  it('flags a job active past its expiry as a maintenance problem', () => {
    const pastExpiry = snapshot({
      queues: [queueSummary({ queue: 'media/resize' })],
      stuck: [
        stuckJob({ queue: 'media/resize', activeSeconds: 4 * 3600, expireSeconds: 900 }),
      ],
    });

    const [finding] = stuckJobsRule(pastExpiry, T);

    expect(finding?.severity).toBe('critical');
    expect(finding?.explanation).toMatch(/maintenance loop may not be running/);
  });

  it('is only a warning when the job is merely old and heartbeats are unknown', () => {
    const slow = snapshot({
      queues: [queueSummary({ queue: 'media/resize' })],
      stuck: [
        stuckJob({ queue: 'media/resize', activeSeconds: 3 * 3600, expireSeconds: null }),
      ],
    });

    const [finding] = stuckJobsRule(slow, T);

    expect(finding?.severity).toBe('warning');
    expect(finding?.explanation).toMatch(/may simply be slow/);
  });

  it('leaves out long-running jobs that are still heartbeating inside their expiry', () => {
    const live = (activeSeconds: number) =>
      stuckJob({
        queue: 'ml/train',
        activeSeconds,
        expireSeconds: 12 * 3600,
        heartbeatAgeSeconds: 20,
        heartbeatSeconds: 60,
      });
    const allAlive = snapshot({
      queues: [queueSummary({ queue: 'ml/train' })],
      stuck: [live(3 * 3600), live(6 * 3600)],
    });
    expect(stuckJobsRule(allAlive, T)).toHaveLength(0);

    const oneLost = snapshot({
      queues: [queueSummary({ queue: 'ml/train' })],
      stuck: [
        live(3 * 3600),
        live(6 * 3600),
        stuckJob({
          queue: 'ml/train',
          activeSeconds: 4 * 3600,
          expireSeconds: 12 * 3600,
          heartbeatAgeSeconds: 2 * 3600,
          heartbeatSeconds: 60,
        }),
      ],
    });
    const [finding] = stuckJobsRule(oneLost, T);
    expect(finding?.severity).toBe('critical');
    expect(finding?.title).toMatch(/^1 stuck job/);
    expect(finding?.evidence).toMatchObject({ stuckCount: 1, liveLongRunning: 2, heartbeatAbandoned: 1 });
    expect(finding?.explanation).toMatch(/other 2 long-running job\(s\).*not part of this finding/);
  });

  it('puts the destructive step last and marks it dangerous', () => {
    const abandoned = snapshot({
      queues: [queueSummary({ queue: 'media/resize' })],
      stuck: [stuckJob({ queue: 'media/resize', heartbeatAgeSeconds: 9000, heartbeatSeconds: 60 })],
    });

    const [finding] = stuckJobsRule(abandoned, T);
    const last = finding?.recovery.at(-1);

    expect(last?.safety).toBe('dangerous');
    expect(finding?.recovery[0]?.safety).toBe('safe');
  });
});

describe('missed-schedule', () => {
  it('fires when the latest firing predates the last expected tick', () => {
    const missed = snapshot({
      queues: [queueSummary({ queue: 'app/cron' })],
      schedules: [scheduleStatus()],
    });

    const [finding] = missedScheduleRule(missed, T);

    expect(finding?.rule).toBe('missed-schedule');
    expect(finding?.queue).toBe('app/cron');
  });

  it('distinguishes never-fired from stopped-firing', () => {
    const neverRan = snapshot({
      queues: [queueSummary({ queue: 'app/cron' })],
      schedules: [scheduleStatus({ lastFiredAt: null })],
    });

    const [finding] = missedScheduleRule(neverRan, T);

    expect(finding?.title).toMatch(/never fired/);
    expect(finding?.explanation).toMatch(/never booted|cron is not running/);
  });

  it('escalates to critical once a day late', () => {
    const veryLate = snapshot({
      schedules: [scheduleStatus({ latenessSeconds: 48 * 3600 })],
    });

    expect(missedScheduleRule(veryLate, T)[0]?.severity).toBe('critical');
  });

  it('does not fire for a schedule that is not missed', () => {
    const fine = snapshot({
      schedules: [scheduleStatus({ missed: false, latenessSeconds: null })],
    });

    expect(missedScheduleRule(fine, T)).toHaveLength(0);
  });

  it('reports an unparseable cron separately rather than as a miss', () => {
    const broken = snapshot({
      schedules: [
        scheduleStatus({ missed: false, cron: 'every tuesday', cronError: 'invalid expression' }),
      ],
    });

    const [finding] = missedScheduleRule(broken, T);

    expect(finding?.rule).toBe('invalid-cron');
  });
});

describe('retention-window', () => {
  it('explains a failed-row count that disagrees with the windowed one', () => {
    const stale = snapshot({
      queues: [
        queueSummary({
          queue: 'app/webhooks',
          failedAllTime: 42,
          failedInWindow: 2,
        }),
      ],
    });

    const [finding] = retentionWindowRule(stale, T);

    expect(finding?.severity).toBe('info');
    expect(finding?.evidence['staleFailedRows']).toBe(40);
    expect(finding?.explanation).toMatch(/retained history, not current breakage/);
  });

  it('stays quiet when the two counts agree', () => {
    const agreed = snapshot({
      queues: [queueSummary({ failedAllTime: 3, failedInWindow: 3 })],
    });

    expect(retentionWindowRule(agreed, T)).toHaveLength(0);
  });

  it('does not make an otherwise healthy queue report as unhealthy', () => {
    const stale = snapshot({
      queues: [queueSummary({ queue: 'app/webhooks', failedAllTime: 42, failedInWindow: 0 })],
    });

    expect(diagnose(stale).summary.healthy).toBe(true);
  });
});

describe('duplicate-registration', () => {
  it('fires when a cron queue is enqueued twice for the same tick', () => {
    const doubled = snapshot({
      duplicateFirings: [
        { queue: 'app/cleanup', firedAt: isoAgo(3600), count: 2 },
        { queue: 'app/cleanup', firedAt: isoAgo(7200), count: 2 },
        { queue: 'app/cleanup', firedAt: isoAgo(10800), count: 2 },
      ],
    });

    const [finding] = duplicateRegistrationRule(doubled, T);

    expect(finding?.rule).toBe('duplicate-registration');
    expect(finding?.evidence['duplicatedTicks']).toBe(3);
    expect(finding?.explanation).toMatch(/registered twice/);
  });

  it('ignores a single duplicated tick as noise', () => {
    const once = snapshot({
      duplicateFirings: [{ queue: 'app/cleanup', firedAt: isoAgo(3600), count: 2 }],
    });

    expect(duplicateRegistrationRule(once, T)).toHaveLength(0);
  });
});

describe('dead-queue', () => {
  it('mentions a long-registered queue that holds nothing', () => {
    const idle = snapshot({
      queues: [
        queueSummary({
          queue: 'app/legacy-export',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({
            queue: 'app/legacy-export',
            createdAt: isoAgo(45 * 24 * 3600),
          }),
        }),
      ],
    });

    const [finding] = deadQueueRule(idle, T);

    expect(finding?.severity).toBe('info');
    expect(finding?.queue).toBe('app/legacy-export');
  });

  it('bounds the claim by the retention window rather than saying "no jobs"', () => {
    // An empty job table cannot prove a queue never ran — finished rows are
    // deleted once they pass retention. The honest, checkable statement is
    // "nothing for at least the retention window".
    const idle = snapshot({
      queues: [
        queueSummary({
          queue: 'app/legacy-export',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({
            queue: 'app/legacy-export',
            createdAt: isoAgo(45 * 24 * 3600),
            deleteAfterSeconds: 14 * 24 * 3600,
          }),
        }),
      ],
    });

    const [finding] = deadQueueRule(idle, T);

    expect(finding?.title).toMatch(/no jobs for at least 14d/);
    expect(finding?.evidence).toMatchObject({
      deleteAfterSeconds: 14 * 24 * 3600,
      idleAtLeastSeconds: 14 * 24 * 3600,
    });
  });

  it('never claims a longer quiet period than the queue has existed', () => {
    // Retention longer than the queue's own age would otherwise produce
    // "no jobs for at least 30d" about a queue registered 10 days ago.
    const young = snapshot({
      queues: [
        queueSummary({
          queue: 'app/recent',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({
            queue: 'app/recent',
            createdAt: isoAgo(10 * 24 * 3600),
            deleteAfterSeconds: 30 * 24 * 3600,
          }),
        }),
      ],
    });

    const [finding] = deadQueueRule(young, T);

    expect(finding?.title).toMatch(/no jobs for at least 10d/);
    expect(finding?.evidence).toMatchObject({ idleAtLeastSeconds: 10 * 24 * 3600 });
  });

  it('falls back to the unbounded wording when retention is unknown', () => {
    // graphile-worker exposes no per-queue retention; inventing a number
    // would be worse than the vaguer sentence.
    const noRetention = snapshot({
      queues: [
        queueSummary({
          queue: 'app/unknown-retention',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({
            queue: 'app/unknown-retention',
            createdAt: isoAgo(45 * 24 * 3600),
            deleteAfterSeconds: null,
          }),
        }),
      ],
    });

    const [finding] = deadQueueRule(noRetention, T);

    expect(finding?.title).toMatch(/holds no jobs/);
    expect(finding?.evidence).not.toHaveProperty('deleteAfterSeconds');
  });

  it('stays quiet for a freshly registered queue', () => {
    const fresh = snapshot({
      queues: [
        queueSummary({
          queue: 'app/new',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({ queue: 'app/new', createdAt: isoAgo(3600) }),
        }),
      ],
    });

    expect(deadQueueRule(fresh, T)).toHaveLength(0);
  });

  it('leaves scheduled queues to the missed-schedule rule', () => {
    const scheduled = snapshot({
      queues: [
        queueSummary({
          queue: 'app/cron',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({ queue: 'app/cron', createdAt: isoAgo(45 * 24 * 3600) }),
        }),
      ],
      schedules: [scheduleStatus({ queue: 'app/cron' })],
    });

    expect(deadQueueRule(scheduled, T)).toHaveLength(0);
  });
});

describe('capability gating', () => {
  /**
   * A backend that cannot answer a question must stay silent rather than
   * report a zero — a zero reads like a measurement.
   */
  const withoutCapabilities = (over: Record<string, boolean>) =>
    schemaProbe({
      capabilities: { ...FULL_CAPABILITIES, ...over },
    });

  it('skips expiry-overrun when the backend records no expiry', () => {
    const base = snapshot({
      probe: withoutCapabilities({ jobExpiry: false }),
      queues: [
        queueSummary({
          queue: 'app/sync',
          config: queueConfig({ queue: 'app/sync', expireSeconds: 1800 }),
        }),
      ],
      recentFailedJobs: Array.from({ length: 6 }, (_, i) =>
        failedJob({ id: `j${i}`, queue: 'app/sync', durationSeconds: 1795 }),
      ),
    });

    expect(expiryOverrunRule(base, T)).toHaveLength(0);
  });

  it('skips retention-window when finished jobs are deleted', () => {
    const base = snapshot({
      probe: withoutCapabilities({ retainsFinishedJobs: false }),
      queues: [queueSummary({ failedAllTime: 40, failedInWindow: 0 })],
    });

    expect(retentionWindowRule(base, T)).toHaveLength(0);
  });

  it('skips duplicate-registration without firing history', () => {
    const base = snapshot({
      probe: withoutCapabilities({ firingHistory: false }),
      duplicateFirings: [
        { queue: 'app/cron', firedAt: isoAgo(3600), count: 2 },
        { queue: 'app/cron', firedAt: isoAgo(7200), count: 2 },
      ],
    });

    expect(duplicateRegistrationRule(base, T)).toHaveLength(0);
  });

  it('skips dead-queue without a queue registry', () => {
    const base = snapshot({
      probe: withoutCapabilities({ queueConfig: false }),
      queues: [
        queueSummary({
          queue: 'app/idle',
          totalRows: 0,
          completedInWindow: 0,
          config: queueConfig({ queue: 'app/idle', createdAt: isoAgo(45 * 24 * 3600) }),
        }),
      ],
    });

    expect(deadQueueRule(base, T)).toHaveLength(0);
  });

  it('still runs the rules that do not depend on a missing capability', () => {
    const base = snapshot({
      probe: withoutCapabilities({
        retainsFinishedJobs: false,
        jobExpiry: false,
        heartbeats: false,
        schedules: false,
        queueConfig: false,
        firingHistory: false,
      }),
      queues: [queueSummary({ queue: 'app/storm' })],
      failures: [
        failureBreakdown({
          queue: 'app/storm',
          total: 140,
          topErrors: [{ message: 'HTTP 429', count: 140 }],
          buckets: evenBuckets(140, 50),
          firstAt: isoAgo(7200),
          lastAt: isoAgo(7040),
        }),
      ],
      stuck: [stuckJob({ queue: 'app/storm', activeSeconds: 5 * 3600, expireSeconds: null })],
    });

    const rules = new Set(diagnose(base).findings.map((finding) => finding.rule));

    expect(rules.has('retry-storm')).toBe(true);
    expect(rules.has('stuck-jobs')).toBe(true);
  });
});

describe('diagnose()', () => {
  it('ranks critical findings above warnings and info', () => {
    const messy = snapshot({
      queues: [
        queueSummary({ queue: 'a/storm' }),
        queueSummary({ queue: 'b/webhooks', failedAllTime: 40, failedInWindow: 0 }),
      ],
      failures: [
        failureBreakdown({
          queue: 'a/storm',
          total: 140,
          topErrors: [{ message: 'HTTP 429', count: 140 }],
          buckets: evenBuckets(140, 50),
          firstAt: isoAgo(7200),
          lastAt: isoAgo(7040),
        }),
      ],
      schedules: [scheduleStatus()],
    });

    const { findings, summary } = diagnose(messy);
    const severities = findings.map((finding) => finding.severity);

    expect(severities[0]).toBe('critical');
    expect(severities).toEqual([...severities].sort((a, b) =>
      ['critical', 'warning', 'info'].indexOf(a) - ['critical', 'warning', 'info'].indexOf(b),
    ));
    expect(summary.healthy).toBe(false);
    expect(summary.headline).toMatch(/Most urgent/);
  });

  it('reports a clean bill of health when nothing fires', () => {
    const healthy = snapshot({ queues: [queueSummary()] });
    const { findings, summary } = diagnose(healthy);

    expect(findings).toHaveLength(0);
    expect(summary.healthy).toBe(true);
    expect(summary.headline).toMatch(/No problems found/);
  });
});
