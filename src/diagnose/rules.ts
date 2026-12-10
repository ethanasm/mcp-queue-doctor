import { classifyError, describeFailureClass, type FailureClass } from './classify.js';
import type { Finding, RecoveryStep, Rule, Snapshot } from './types.js';

/** Non-internal queues only — pg-boss's own bookkeeping is not the operator's problem. */
function operatorQueues(snapshot: Snapshot) {
  return snapshot.queues.filter((queue) => !queue.internal);
}

function peakPerMinute(buckets: readonly { count: number }[]): number {
  return buckets.reduce((max, bucket) => Math.max(max, bucket.count), 0);
}

/**
 * Log lines for a queue, trimmed to a sample.
 *
 * Returned as `undefined` when nothing is configured or nothing matched, so
 * the evidence object simply omits the key rather than carrying an empty array
 * that reads like "we looked and the logs were silent".
 */
function correlatedLogs(
  snapshot: Snapshot,
  queue: string,
  limit: number,
): readonly unknown[] | undefined {
  if (!snapshot.logs.configured || !snapshot.logs.ok) return undefined;
  const entries = snapshot.logs.byQueue[queue];
  if (entries === undefined || entries.length === 0) return undefined;
  return entries.slice(0, limit).map((entry) => ({
    at: entry.timestamp,
    level: entry.level,
    event: entry.event,
    message: entry.message,
  }));
}

function spanSeconds(firstAt: string | null, lastAt: string | null): number | null {
  if (firstAt === null || lastAt === null) return null;
  const span = Date.parse(lastAt) - Date.parse(firstAt);
  return Number.isFinite(span) ? Math.round(span / 1000) : null;
}

/** Recovery advice keyed on what actually broke. */
function recoveryForFailureClass(failureClass: FailureClass, queue: string): RecoveryStep[] {
  const stopEnqueuing: RecoveryStep = {
    action: `Stop enqueuing to ${queue} until the cause is addressed — every new job feeds the same failure.`,
    safety: 'safe',
  };

  switch (failureClass) {
    case 'rate_limit':
      return [
        stopEnqueuing,
        {
          action:
            'Confirm when the upstream quota window resets, and treat that — not the failure count — as the time to resume.',
          safety: 'safe',
        },
        {
          action:
            'Add a cooldown gate in the client: after N consecutive 429s, suppress calls for a fixed period instead of retrying each job individually.',
          safety: 'safe',
        },
        {
          action:
            'Do NOT bulk-retry these jobs yet. The upstream is still limited, so a retry sweep re-burns the retry budget and produces a second storm.',
          safety: 'dangerous',
        },
      ];
    case 'transient_transport':
      return [
        {
          action:
            'Add a bounded retry on a fresh connection inside the client. Keep-alive sockets reset under sustained load, and one in-client retry usually clears it without involving the queue at all.',
          safety: 'safe',
        },
        {
          action: 'Check the upstream for a genuine outage before assuming the fault is local.',
          safety: 'safe',
        },
        {
          action: 'Once the upstream is healthy, retrying these jobs is usually safe.',
          safety: 'caution',
        },
      ];
    case 'auth':
      return [
        stopEnqueuing,
        {
          action:
            'Check the credential this queue uses — a run-wide 401/403 storm is a revoked or rotated secret, not a per-job problem. Retrying cannot fix it.',
          safety: 'safe',
        },
        {
          action:
            'Consider aborting the whole run on the first authorisation failure rather than letting every job fail in turn.',
          safety: 'safe',
        },
      ];
    case 'not_found':
      return [
        {
          action:
            'Check whether the upstream resource was removed or renamed. If the jobs reference stale ids, retrying will fail identically.',
          safety: 'safe',
        },
        { action: 'Cancel jobs that reference resources that no longer exist.', safety: 'caution' },
      ];
    case 'unknown':
      return [
        {
          action: `Read the full error on a sample job: job_detail on one of the ${queue} failures.`,
          safety: 'safe',
        },
        stopEnqueuing,
        { action: 'Retry only once the underlying error is understood.', safety: 'caution' },
      ];
  }
}

/**
 * Retry storm — many failures in one queue, concentrated in time and dominated
 * by a single error.
 *
 * Motivating incident: a setlist.fm daily quota tipped over and 875
 * corpus-fill jobs failed in one night. The count alone suggested 875
 * problems; the shape showed one, and the fix was a cooldown gate rather than
 * 875 retries.
 */
export const retryStormRule: Rule = (snapshot, thresholds) => {
  const findings: Finding[] = [];
  const internal = new Set(snapshot.queues.filter((q) => q.internal).map((q) => q.queue));

  for (const breakdown of snapshot.failures) {
    if (internal.has(breakdown.queue)) continue;
    if (breakdown.total < thresholds.stormMinFailures) continue;

    const top = breakdown.topErrors[0];
    if (top === undefined) continue;

    const dominantShare = top.count / breakdown.total;
    const peak = peakPerMinute(breakdown.buckets);
    const burst = peak >= thresholds.stormPeakPerMinute || breakdown.total >= thresholds.stormCriticalFailures;

    if (dominantShare < thresholds.stormDominantShare || !burst) continue;

    const failureClass = classifyError(top.message);
    const span = spanSeconds(breakdown.firstAt, breakdown.lastAt);
    const severity = breakdown.total >= thresholds.stormCriticalFailures ? 'critical' : 'warning';

    findings.push({
      rule: 'retry-storm',
      severity,
      title: `${breakdown.total} failures in ${breakdown.queue}, ${Math.round(dominantShare * 100)}% one error`,
      queue: breakdown.queue,
      explanation:
        `${breakdown.queue} failed ${breakdown.total} times` +
        (span === null ? '' : ` over ${formatDuration(span)}`) +
        `, peaking at ${peak} failures in a single minute. ` +
        `${Math.round(dominantShare * 100)}% share one error, which looks like ${describeFailureClass(failureClass)}. ` +
        'This is one fault reproduced many times, not many separate faults — so the fix belongs at the ' +
        'source, and retrying the jobs individually will simply reproduce it again.',
      evidence: {
        totalFailures: breakdown.total,
        dominantError: top.message,
        dominantCount: top.count,
        dominantSharePct: Math.round(dominantShare * 100),
        classifiedAs: failureClass,
        peakFailuresPerMinute: peak,
        spanSeconds: span,
        firstFailureAt: breakdown.firstAt,
        lastFailureAt: breakdown.lastAt,
        otherErrors: breakdown.topErrors.slice(1, 4),
        busiestMinutes: [...breakdown.buckets].sort((a, b) => b.count - a.count).slice(0, 5),
        correlatedLogs: correlatedLogs(snapshot, breakdown.queue, thresholds.correlatedLogSample),
      },
      recovery: recoveryForFailureClass(failureClass, breakdown.queue),
    });
  }

  return findings;
};

/**
 * Expiry overrun — failures whose duration piles up at the queue's configured
 * expiry, meaning the jobs are being killed rather than erroring.
 *
 * Motivating incident: a full-corpus Spotify sweep could not finish inside a
 * 30-minute pg-boss expiry once upstream 429s slowed it down. It was reported
 * as a job failure every night; the actual fix was an internal wall-clock
 * budget that stopped cleanly with partial progress, and processing
 * stalest-first so truncated runs still cycled the corpus.
 */
export const expiryOverrunRule: Rule = (snapshot, thresholds) => {
  // Without a recorded expiry there is no limit for durations to cluster at.
  if (!snapshot.probe.capabilities.jobExpiry) return [];

  const findings: Finding[] = [];
  const configByQueue = new Map(
    snapshot.queues.filter((q) => !q.internal).map((q) => [q.queue, q.config]),
  );

  const byQueue = new Map<string, typeof snapshot.recentFailedJobs>();
  for (const job of snapshot.recentFailedJobs) {
    byQueue.set(job.queue, [...(byQueue.get(job.queue) ?? []), job]);
  }

  for (const [queue, jobs] of byQueue) {
    const config = configByQueue.get(queue);
    const expireSeconds = config?.expireSeconds ?? null;
    if (expireSeconds === null || expireSeconds <= 0) continue;

    const threshold = expireSeconds * thresholds.expiryProximity;
    const atExpiry = jobs.filter(
      (job) => job.durationSeconds !== null && job.durationSeconds >= threshold,
    );
    if (atExpiry.length < thresholds.expiryMinJobs) continue;
    if (atExpiry.length / jobs.length < 0.5) continue;

    findings.push({
      rule: 'expiry-overrun',
      severity: 'warning',
      title: `${atExpiry.length} jobs in ${queue} are being killed at their ${expireSeconds}s expiry`,
      queue,
      explanation:
        `${atExpiry.length} of ${jobs.length} recent failures in ${queue} ran to within ` +
        `${Math.round(thresholds.expiryProximity * 100)}% of the queue's ${expireSeconds}s expiry before failing. ` +
        'Jobs that fail on their own fail at varied durations; a cluster at the limit means pg-boss is ' +
        'reclaiming them mid-flight. The handler is not broken — it is being cut off, so the error it ' +
        'reports is a symptom and retrying it changes nothing.',
      evidence: {
        expireSeconds,
        jobsAtExpiry: atExpiry.length,
        totalRecentFailures: jobs.length,
        durationsSeconds: atExpiry.slice(0, 10).map((job) => job.durationSeconds),
        sampleJobIds: atExpiry.slice(0, 5).map((job) => job.id),
      },
      recovery: [
        {
          action:
            'Give the handler an internal wall-clock budget shorter than the expiry, so it stops cleanly with partial progress instead of being killed mid-write.',
          safety: 'safe',
        },
        {
          action:
            'Process work stalest-first, so a truncated run still cycles the whole backlog over successive runs rather than re-doing the same head every time.',
          safety: 'safe',
        },
        {
          action: `Raise the queue's expiry above the real runtime if the work genuinely needs longer than ${expireSeconds}s.`,
          safety: 'caution',
          command: `-- inspect current settings\nSELECT name, expire_seconds, retention_seconds FROM pgboss.queue WHERE name = '${queue}';`,
        },
      ],
    });
  }

  return findings;
};

/**
 * Stuck workers — jobs that have been active far too long, or whose worker has
 * stopped sending heartbeats.
 *
 * Heartbeats make this decisive: an old job whose worker is still checking in
 * is slow, while an old job whose worker went quiet is abandoned, and those
 * need opposite responses.
 */
export const stuckJobsRule: Rule = (snapshot, thresholds) => {
  const internal = new Set(snapshot.queues.filter((q) => q.internal).map((q) => q.queue));
  const byQueue = new Map<string, typeof snapshot.stuck>();
  for (const job of snapshot.stuck) {
    if (internal.has(job.queue)) continue;
    byQueue.set(job.queue, [...(byQueue.get(job.queue) ?? []), job]);
  }

  const findings: Finding[] = [];

  for (const [queue, active] of byQueue) {
    // A job whose worker is heartbeating and which is inside its expiry is
    // slow, not stuck: long-running work (transcodes, training) is normal.
    // Without heartbeat data it cannot be told apart, so it stays in.
    const alive = (job: (typeof active)[number]): boolean =>
      job.heartbeatAgeSeconds !== null &&
      job.heartbeatSeconds !== null &&
      job.heartbeatAgeSeconds <= job.heartbeatSeconds * thresholds.heartbeatMissedMultiplier &&
      !(job.expireSeconds !== null && job.activeSeconds > job.expireSeconds);
    const jobs = active.filter((job) => !alive(job));
    const live = active.length - jobs.length;
    if (jobs.length === 0) continue;

    const abandoned = jobs.filter((job) => {
      if (job.heartbeatAgeSeconds === null || job.heartbeatSeconds === null) return false;
      return job.heartbeatAgeSeconds > job.heartbeatSeconds * thresholds.heartbeatMissedMultiplier;
    });
    const pastExpiry = jobs.filter(
      (job) => job.expireSeconds !== null && job.activeSeconds > job.expireSeconds,
    );
    const oldest = jobs.reduce(
      (max, job) => (job.activeSeconds > max ? job.activeSeconds : max),
      0,
    );

    const workerGone = abandoned.length > 0;
    const severity = workerGone || pastExpiry.length > 0 ? 'critical' : 'warning';

    const liveNote =
      live > 0
        ? ` The other ${live} long-running job(s) in ${queue} are still heartbeating within their expiry, ` +
          'so they are slow, not stuck, and are not part of this finding.'
        : '';
    const explanation = (workerGone
      ? `${abandoned.length} job(s) in ${queue} have a worker that stopped sending heartbeats — the process ` +
        'holding them is almost certainly gone (killed without a graceful shutdown, OOM, or a container ' +
        'replaced mid-job). The rows will stay active until pg-boss maintenance reclaims them at expiry.'
      : pastExpiry.length > 0
        ? `${pastExpiry.length} job(s) in ${queue} have been active longer than their configured expiry. ` +
          'pg-boss should have reclaimed them, so the maintenance loop may not be running — which would ' +
          'mean nothing is cleaning up any queue, not just this one.'
        : `${jobs.length} job(s) in ${queue} have been active for over ${formatDuration(snapshot.stuckAfterSeconds)}. ` +
          'They may simply be slow; without heartbeat data this cannot be told apart from an abandoned worker.') +
      liveNote;

    findings.push({
      rule: 'stuck-jobs',
      severity,
      title: `${jobs.length} stuck job(s) in ${queue}, oldest active ${formatDuration(oldest)}`,
      queue,
      explanation,
      evidence: {
        stuckCount: jobs.length,
        liveLongRunning: live,
        heartbeatAbandoned: abandoned.length,
        pastExpiry: pastExpiry.length,
        oldestActiveSeconds: oldest,
        samples: jobs.slice(0, 5).map((job) => ({
          id: job.id,
          activeSeconds: job.activeSeconds,
          expireSeconds: job.expireSeconds,
          heartbeatAgeSeconds: job.heartbeatAgeSeconds,
        })),
        correlatedLogs: correlatedLogs(snapshot, queue, thresholds.correlatedLogSample),
      },
      recovery: [
        {
          action:
            'Confirm whether a worker process is actually alive and consuming this queue. If one is, the jobs are slow rather than stuck and nothing needs doing.',
          safety: 'safe',
        },
        {
          action:
            'Check that pg-boss maintenance is running — it is what reclaims expired active jobs, and if it has stopped, every queue will accumulate them.',
          safety: 'safe',
        },
        {
          action:
            'Once the worker is confirmed dead, let maintenance reclaim the jobs at expiry rather than intervening.',
          safety: 'safe',
        },
        {
          action:
            'Only if the jobs must clear immediately and you are certain no worker still holds them, fail the rows by hand. Doing this while a worker is alive gives you two runs of the same job.',
          safety: 'dangerous',
          command: `-- verify no live worker first\nSELECT id, started_on, heartbeat_on FROM pgboss.job WHERE name = '${queue}' AND state = 'active';`,
        },
      ],
    });
  }

  return findings;
};

/**
 * Missed schedules — a cron queue whose latest firing is older than its own
 * cron expression implies.
 *
 * Expectations come from pg-boss's `schedule` table, so this covers every
 * registered cron automatically rather than a hand-maintained list that
 * silently stops covering whatever nobody remembered to add.
 */
export const missedScheduleRule: Rule = (snapshot, thresholds) => {
  const findings: Finding[] = [];
  const queuesWithRows = new Map(snapshot.queues.map((queue) => [queue.queue, queue]));

  for (const schedule of snapshot.schedules) {
    if (schedule.cronError !== null) {
      findings.push({
        rule: 'invalid-cron',
        severity: 'warning',
        title: `Schedule for ${schedule.queue} has an unparseable cron expression`,
        queue: schedule.queue,
        explanation:
          `The schedule registered for ${schedule.queue} has cron "${schedule.cron}", which could not be ` +
          `parsed: ${schedule.cronError}. Whether pg-boss fires it at all cannot be determined, and no ` +
          'expectation can be derived for it.',
        evidence: { cron: schedule.cron, timezone: schedule.timezone, error: schedule.cronError },
        recovery: [
          { action: 'Correct the cron expression where the schedule is registered.', safety: 'safe' },
        ],
      });
      continue;
    }

    if (!schedule.missed) continue;

    const lateness = schedule.latenessSeconds ?? 0;
    const summary = queuesWithRows.get(schedule.queue);
    const neverRan = schedule.lastFiredAt === null;
    const severity = lateness >= thresholds.missedScheduleCriticalSeconds ? 'critical' : 'warning';

    findings.push({
      rule: 'missed-schedule',
      severity,
      title: neverRan
        ? `${schedule.queue} has never fired despite being scheduled`
        : `${schedule.queue} missed its scheduled run by ${formatDuration(lateness)}`,
      queue: schedule.queue,
      explanation: neverRan
        ? `A schedule exists for ${schedule.queue} ("${schedule.cron}" ${schedule.timezone}), but no job has ` +
          'ever been enqueued for it. That points at the scheduler rather than the handler: either the ' +
          'process registering the schedule never booted, or pg-boss cron is not running.'
        : `${schedule.queue} was expected to fire at ${schedule.expectedPreviousAt} ` +
          `("${schedule.cron}" ${schedule.timezone}) but its most recent job was enqueued at ` +
          `${schedule.lastFiredAt} — ${formatDuration(lateness)} late. The queue has fired before, so ` +
          'the schedule is registered; something stopped it recently.',
      evidence: {
        cron: schedule.cron,
        timezone: schedule.timezone,
        expectedPreviousAt: schedule.expectedPreviousAt,
        nextExpectedAt: schedule.nextExpectedAt,
        lastFiredAt: schedule.lastFiredAt,
        latenessSeconds: lateness,
        rowsCurrentlyInQueue: summary?.totalRows ?? 0,
      },
      recovery: [
        {
          action:
            'Check that the process which registers schedules is running, and that it registered this one at boot.',
          safety: 'safe',
        },
        {
          action:
            'Confirm pg-boss cron is active — the version table records when it last ran, and a stopped cron stops every schedule at once.',
          safety: 'safe',
          command: 'SELECT version, cron_on FROM pgboss.version;',
        },
        {
          action: `Verify the timezone is what you meant: this schedule is evaluated in ${schedule.timezone}.`,
          safety: 'safe',
        },
        {
          action: 'Enqueue one run by hand to confirm the handler still works, once the cause is known.',
          safety: 'caution',
        },
      ],
    });
  }

  return findings;
};

/**
 * Retention-window confusion — the meta-rule.
 *
 * pg-boss keeps finished rows for the queue's deleteAfterSeconds, so an unbounded count
 * of `failed` rows disagrees with a windowed one. Motivating incident: a
 * morning health email stayed yellow for days after the underlying bug was
 * fixed, contradicting the windowed check sitting next to it, because it was
 * counting rows that had failed days earlier.
 *
 * This finding is informational by design. It exists so the *other* numbers
 * are read correctly.
 */
export const retentionWindowRule: Rule = (snapshot, thresholds) => {
  // A backend that deletes finished jobs has no retained history to be
  // misread, so there is nothing here to warn about.
  if (!snapshot.probe.capabilities.retainsFinishedJobs) return [];

  const findings: Finding[] = [];

  for (const queue of operatorQueues(snapshot)) {
    const stale = queue.failedAllTime - queue.failedInWindow;
    if (stale < thresholds.retentionMismatchMin) continue;

    const deleteAfterSeconds = queue.config?.deleteAfterSeconds ?? null;

    findings.push({
      rule: 'retention-window',
      severity: 'info',
      title: `${queue.queue} holds ${stale} failed rows older than the window`,
      queue: queue.queue,
      explanation:
        `${queue.queue} has ${queue.failedAllTime} rows in the failed state, but only ` +
        `${queue.failedInWindow} of them failed within the last ${formatDuration(snapshot.windowSeconds)}. ` +
        'The rest are retained history, not current breakage — pg-boss keeps finished rows for the ' +
        `queue's deleteAfterSeconds${deleteAfterSeconds === null ? '' : ` (${formatDuration(deleteAfterSeconds)})`} ` +
        'before deleting them, once maintenance runs. Counting failed rows without a time bound reports failures from bugs ' +
        'that were fixed days ago.',
      evidence: {
        failedAllTime: queue.failedAllTime,
        failedInWindow: queue.failedInWindow,
        staleFailedRows: stale,
        windowSeconds: snapshot.windowSeconds,
        deleteAfterSeconds,
      },
      recovery: [
        {
          action:
            'Bound any failed-job count on when the job finished, not on the row merely existing. This is the difference between "did something break last night" and "has anything ever broken".',
          safety: 'safe',
        },
      ],
    });
  }

  return findings;
};

/**
 * Duplicate worker registration — a cron queue enqueued more than once for the
 * same tick.
 *
 * Motivating incident: a Next.js instrumentation hook invoked its job
 * registration twice in one process, so every cron ran double for weeks. It
 * surfaced only as duplicated log lines; from the queue's side it is visible
 * as two jobs bearing the same creation instant.
 */
export const duplicateRegistrationRule: Rule = (snapshot, thresholds) => {
  // Detecting a doubled tick needs the individual firings to persist as rows.
  if (!snapshot.probe.capabilities.firingHistory) return [];

  const byQueue = new Map<string, typeof snapshot.duplicateFirings>();
  for (const firing of snapshot.duplicateFirings) {
    byQueue.set(firing.queue, [...(byQueue.get(firing.queue) ?? []), firing]);
  }

  const findings: Finding[] = [];

  for (const [queue, firings] of byQueue) {
    if (firings.length < thresholds.duplicateTickMin) continue;
    const worst = firings.reduce((max, firing) => Math.max(max, firing.count), 0);

    findings.push({
      rule: 'duplicate-registration',
      severity: 'warning',
      title: `${queue} was enqueued more than once for ${firings.length} scheduled tick(s)`,
      queue,
      explanation:
        `${queue} is a scheduled queue, so each tick should produce exactly one job — but ` +
        `${firings.length} tick(s) produced more, up to ${worst} at once. That is the signature of the ` +
        'same schedule or worker being registered twice in one process, which doubles every run: double ' +
        'the upstream calls, double the cost, and any non-idempotent handler doing its work twice.',
      evidence: {
        duplicatedTicks: firings.length,
        worstTickCount: worst,
        samples: firings.slice(0, 5),
      },
      recovery: [
        {
          action:
            'Make job registration idempotent — guard it so a second call against the same instance is suppressed rather than adding another consumer.',
          safety: 'safe',
        },
        {
          action:
            'Check whether your framework invokes the registration entry point more than once per process (hot reload and instrumentation hooks are the usual culprits).',
          safety: 'safe',
        },
        {
          action: 'Confirm handlers are idempotent, since some runs have already happened twice.',
          safety: 'safe',
        },
      ],
    });
  }

  return findings;
};

/**
 * Dead queue — registered, not scheduled, and holding nothing at all.
 *
 * Deliberately narrow and informational. Retention deletes finished rows, so
 * "no rows" is ambiguous for a busy queue; it is only worth mentioning for a
 * queue that has been registered a long time and has nothing whatsoever.
 */
export const deadQueueRule: Rule = (snapshot, thresholds) => {
  // "Registered but empty" needs a registry of queues to compare against.
  if (!snapshot.probe.capabilities.queueConfig) return [];

  const scheduled = new Set(snapshot.schedules.map((schedule) => schedule.queue));
  const nowMs = Date.parse(snapshot.now);
  const findings: Finding[] = [];

  for (const queue of operatorQueues(snapshot)) {
    if (queue.totalRows > 0) continue;
    if (scheduled.has(queue.queue)) continue;

    const createdAt = queue.config?.createdAt ?? null;
    if (createdAt === null) continue;
    const ageSeconds = Math.round((nowMs - Date.parse(createdAt)) / 1000);
    if (!Number.isFinite(ageSeconds) || ageSeconds < thresholds.idleQueueSeconds) continue;

    // An empty job table is not evidence the queue never ran — finished rows
    // are deleted once they pass the queue's deleteAfterSeconds. So the strongest
    // claim the data supports is "nothing in at least that long", and
    // saying that is more useful than the vaguer "holds no jobs": it is a
    // bounded statement an operator can check against when they last expected
    // work. The window is only known when the backend exposes queue config, so
    // fall back to the unbounded wording rather than inventing a number.
    const deleteAfterSeconds = queue.config?.deleteAfterSeconds ?? null;
    const quietFor =
      deleteAfterSeconds !== null && deleteAfterSeconds > 0
        ? Math.min(ageSeconds, deleteAfterSeconds)
        : null;
    const quietClause =
      quietFor === null
        ? 'holds no jobs'
        : `has had no jobs for at least ${formatDuration(quietFor)}`;

    findings.push({
      rule: 'dead-queue',
      severity: 'info',
      title: `${queue.queue} has been registered for ${formatDuration(ageSeconds)} and ${quietClause}`,
      queue: queue.queue,
      explanation:
        `${queue.queue} was registered ${formatDuration(ageSeconds)} ago and currently holds no rows in ` +
        'any state. It has no schedule, so nothing enqueues it automatically. That is expected for a ' +
        'queue driven on demand and idle right now — but it also looks exactly like a producer that ' +
        'stopped, or a handler whose registration was dropped in a refactor.' +
        (quietFor === null
          ? ''
          : ` Finished rows are deleted after ${formatDuration(deleteAfterSeconds ?? 0)}, so an empty table only ` +
            'proves the queue has been idle that long — not that it has never run.'),
      evidence: {
        registeredAt: createdAt,
        ageSeconds,
        totalRows: 0,
        ...(deleteAfterSeconds === null ? {} : { deleteAfterSeconds, idleAtLeastSeconds: quietFor }),
      },
      recovery: [
        {
          action:
            'Confirm this queue is still meant to be in use. If it is on-demand and simply idle, nothing is wrong.',
          safety: 'safe',
        },
        {
          action:
            'If work should be arriving, check the producer rather than the worker — there is nothing here for a worker to have failed at.',
          safety: 'safe',
        },
      ],
    });
  }

  return findings;
};

export const ALL_RULES: readonly Rule[] = [
  retryStormRule,
  expiryOverrunRule,
  stuckJobsRule,
  missedScheduleRule,
  duplicateRegistrationRule,
  retentionWindowRule,
  deadQueueRule,
];

export function formatDuration(seconds: number): string {
  const absolute = Math.abs(Math.round(seconds));
  if (absolute < 60) return `${absolute}s`;
  if (absolute < 3600) return `${Math.round(absolute / 60)}m`;
  if (absolute < 86400) return `${Math.round(absolute / 3600)}h`;
  return `${Math.round(absolute / 86400)}d`;
}
