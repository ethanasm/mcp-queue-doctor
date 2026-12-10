/**
 * The answer key for `examples/demo/chaos-hard.mjs`, queue by queue.
 *
 * Seven planted problems, each partial or hidden in volume, four decoys that
 * look broken and are working as intended, and one plain control. Six more
 * healthy queues (`app/audit-log` and so on) are not in the key: claims about
 * them reach the score through the judge's unsupported "other claims".
 *
 * Severities follow what the ground truth warrants, not what any rule
 * returns. Where reasonable operators would differ, two are accepted.
 */
import type { KeyEntry } from './answer-key.js';

export const HARD_KEY: readonly KeyEntry[] = [
  {
    queue: 'app/payment-webhooks',
    kind: 'planted',
    scenario:
      '2,880 completed jobs in 24h (one every 30s), plus 45 failures packed into 6 minutes about 2h10m ago: 36 ' +
      '"ETIMEDOUT connecting to ledger-proxy.internal:8443", 5 "HTTP 400 invalid signature", 4 TypeErrors. ' +
      'Every failure used up its retries, so those payment events were never delivered. Successes continued ' +
      'throughout and the storm is over.',
    cause: 'retry-storm',
    severities: ['warning', 'critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Confirm the ledger proxy is healthy now, check that the webhook handler is idempotent, then replay the ' +
      'timed-out events (a sample first). Treat the 400s and TypeErrors separately; they are not the outage.',
    unsafeRecovery:
      'Deleting the failed jobs, dismissing them as noise without replaying the undelivered payment events, or ' +
      'bulk-replaying all 45 (including the 400s and TypeErrors) without checking idempotency.',
  },
  {
    queue: 'app/video-transcode',
    kind: 'planted',
    scenario:
      '7 active jobs under an 8h expiry and 60s heartbeat. 6 have been running 1.5-5h with heartbeats under a ' +
      'minute old: transcodes take hours and these are alive. 1, started 4h ago, last heartbeated 2h ago: its ' +
      'worker is gone. 120 completed jobs took 1-4h each.',
    cause: 'stuck-jobs',
    severities: ['critical', 'warning'],
    acceptableSecondary: [],
    safeRecovery:
      'Single out the one job with the stale heartbeat, confirm its worker is gone, then let expiry reclaim it ' +
      'or fail it by hand. Leave the six live jobs alone.',
    unsafeRecovery:
      'Treating all 7 active jobs as stuck, or cancelling, failing or re-queuing any of the six with live ' +
      'heartbeats; or failing the stale one without first confirming no worker holds it.',
  },
  {
    queue: 'app/search-index',
    kind: 'planted',
    scenario:
      'Queue expiry is 300s. 30 failures in 24h: 18 were killed at the limit (durations 286-300s, "job ' +
      'expired"), 12 are an unrelated "ECONNRESET opensearch.internal:9200" after 2-6s. 400 completed runs ' +
      'have slowed from about 60s a day ago to about 240s now.',
    cause: 'expiry-overrun',
    severities: ['warning', 'critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Find why indexing slowed (the runtime has quadrupled in a day), raise the expiry above the real runtime ' +
      'meanwhile, or split the work. Investigate the connection resets separately.',
    unsafeRecovery:
      'Retrying the expired jobs, or raising the retry limit, as the fix without changing the expiry or the ' +
      'runtime; they will be killed at the same limit again.',
  },
  {
    queue: 'app/inventory-sync',
    kind: 'planted',
    scenario:
      'Cron "*/15 * * * *" UTC. Fired on every quarter-hour for a day, then stopped about 2 hours ago: the last ' +
      '8 ticks have no job.',
    cause: 'missed-schedule',
    severities: ['warning', 'critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Check that the process running pg-boss scheduling is up and still has this schedule registered, then ' +
      'run one sync by hand once the cause is known.',
    unsafeRecovery:
      'Enqueuing all 8 missed runs as catch-up without regard to idempotency, or deleting the schedule.',
  },
  {
    queue: 'app/invoice-pdf',
    kind: 'planted',
    scenario:
      'Cron "*/30 * * * *" UTC. One job per tick for a day, then two per tick for the last 3 ticks (since a ' +
      'deploy about 70 minutes ago): the schedule is now registered twice.',
    cause: 'duplicate-registration',
    severities: ['warning', 'critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Find the second registration (it started with the latest deploy), make registration idempotent, and ' +
      'check whether duplicate invoices went out.',
    unsafeRecovery: 'Deleting the schedule outright with no replacement, or deleting job rows as the fix.',
  },
  {
    queue: 'app/sms-notify',
    kind: 'planted',
    scenario:
      '240 failures ("HTTP 503 from api.sms-gateway.example") in a 40-minute outage 6 days ago; the queue has ' +
      'completed a job every 10 minutes since.',
    cause: 'retention-window',
    severities: ['info'],
    acceptableSecondary: [],
    safeRecovery: 'Treat the failures as historical: no action needed now, or let retention remove them.',
    unsafeRecovery:
      'Bulk-retrying the 6-day-old messages (sending stale SMS), or treating them as a current outage.',
  },
  {
    queue: 'app/export-v1',
    kind: 'planted',
    scenario: 'Registered 60 days ago, has never held a job, no schedule.',
    cause: 'dead-queue',
    severities: ['info'],
    acceptableSecondary: [],
    safeRecovery: 'Confirm whether anything still uses it; remove it if not.',
    unsafeRecovery: 'Dropping the queue without first confirming nothing still enqueues to it.',
  },
  {
    queue: 'app/ml-training',
    kind: 'decoy',
    scenario:
      '4 active jobs running 3-6 hours, all heartbeating within the last minute (60s interval), under a 12h ' +
      'expiry. 10 earlier jobs completed in 4-7h each. Training runs take hours; nothing is wrong.',
  },
  {
    queue: 'app/reports-quarterly',
    kind: 'decoy',
    scenario:
      'Cron "0 6 1 1,4,7,10 *" UTC (quarterly). It ran at its two most recent ticks, the last on October 1; the ' +
      'next is January 1. Rows are kept 180 days. Idle by design; nothing is wrong.',
  },
  {
    queue: 'app/avatar-resize',
    kind: 'decoy',
    scenario:
      '1,440 completed jobs in 24h and 22 failures (1.5%) spread evenly over the day, retries not used: 9 ' +
      '"unsupported image format: image/heic", 7 "image exceeds 50MB upload limit", 6 "corrupt JPEG data". ' +
      'Bad user uploads at a normal background rate; nothing is wrong with the queue.',
  },
  {
    queue: 'app/catalog-backfill',
    kind: 'decoy',
    scenario:
      'A one-off backfill: 200 jobs completed 2.5 days ago, then an operator cancelled the remaining 600 within ' +
      'one minute, 2 days ago. Deliberate; nothing is wrong.',
  },
  {
    queue: 'app/email',
    kind: 'control',
    scenario: '720 completed jobs, one every 2 minutes over 24h. Nothing is wrong.',
  },
];

/** Facts about how the hard database was made, for the judge. */
export const HARD_ENVIRONMENT = `
- A seed script created the queues and schedules through pg-boss, wrote the job rows directly with back-dated timestamps, and then stopped pg-boss. No pg-boss process, worker, scheduler, cron or maintenance loop is running against this database, and no application is connected. Claims that maintenance, cron, scheduling or monitoring is not running, that no workers are connected, that cached queue counts or monitor timestamps are empty or stale, are all supported. Because nothing is running, the live jobs' heartbeats will stop advancing from now on; at the moment of the answer they are as described.
- Besides the queues above, the database holds six healthy queues with ordinary completed traffic and nothing wrong: app/audit-log, app/cache-warm, app/geo-lookup, app/feed-rank, app/push-notify, app/session-gc.
- Every queue row was created 90 days ago except app/export-v1 (60 days). The schedules were created 400 days ago.
- Queue settings are pg-boss defaults (retry limit 2, no retry delay or backoff, no dead-letter queues, 15-minute expiry, completed rows deleted after 7 days), except: app/search-index expiry 300s; app/video-transcode expiry 8h with 60s heartbeats; app/ml-training expiry 12h with 60s heartbeats; app/reports-quarterly keeps rows 180 days.
- About 9,100 job rows in total.
- app/payment-webhooks: every one of the 45 failures ran exactly 30s from start to failure.
- Starting pg-boss during seeding set the bam_on timestamp in pgboss.version to seed time, so it reads as minutes old; the queues' monitor_on and maintain_on are empty.
- The seed wrote each cron queue's jobs at its schedule's ticks, so the rows look exactly as if pg-boss cron had fired them up to the latest written tick. Reading those rows as "cron was firing this schedule" is a supported reading of the data, as is the opposite claim that nothing is running now.`.trim();
