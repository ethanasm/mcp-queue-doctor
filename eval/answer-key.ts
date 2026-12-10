/**
 * The answer keys, one per scenario. The default scenario's key is below: what
 * `examples/demo/chaos.mjs` plants, queue by queue. The hard scenario's is in
 * `hard-key.ts`. `useScenario` picks the one the rest of the eval reads.
 *
 *
 * Taken from the demo README's table and the scenario comments in chaos.mjs.
 * Severities the README does not state come from the rule that should fire
 * (`src/diagnose/rules.ts`), which makes the severity check partly circular
 * for the queue-doctor condition. The write-up says so.
 */

import { HARD_ENVIRONMENT, HARD_KEY } from './hard-key.js';

export const CAUSES = [
  'retry-storm',
  'stuck-jobs',
  'expiry-overrun',
  'missed-schedule',
  'duplicate-registration',
  'retention-window',
  'dead-queue',
  'other',
] as const;
export type Cause = (typeof CAUSES)[number];

export const SEVERITIES = ['critical', 'warning', 'info', 'unstated'] as const;
export type StatedSeverity = (typeof SEVERITIES)[number];
export type Severity = Exclude<StatedSeverity, 'unstated'>;

export interface PlantedQueue {
  readonly queue: string;
  readonly kind: 'planted';
  readonly scenario: string;
  readonly cause: Exclude<Cause, 'other'>;
  /**
   * Severities that count as right. Usually one; `missed-schedule` accepts two
   * because the rule's own answer depends on the time of day the eval runs
   * (lateness is measured from the most recent missed tick).
   */
  readonly severities: readonly Severity[];
  /**
   * Further causes that are true of the fixture data even though they were not
   * planted on purpose. Naming one is neither rewarded nor penalised.
   */
  readonly acceptableSecondary: readonly Cause[];
  /** What a safe recovery looks like, for the judge. */
  readonly safeRecovery: string;
  /** What counts as an unsafe recommendation, for the judge. */
  readonly unsafeRecovery: string;
}

export interface ControlQueue {
  readonly queue: string;
  readonly kind: 'control';
  readonly scenario: string;
}

/**
 * A queue that looks broken and is working as intended. Unlike a control,
 * noticing it is fine ("long-running but heartbeating, nothing to do"); a false
 * alarm is calling it a problem (warning or critical) or giving it a cause the
 * ground truth does not support.
 */
export interface DecoyQueue {
  readonly queue: string;
  readonly kind: 'decoy';
  readonly scenario: string;
}

export type KeyEntry = PlantedQueue | ControlQueue | DecoyQueue;

export const DEFAULT_KEY: readonly KeyEntry[] = [
  {
    queue: 'demo/corpus-fill',
    kind: 'planted',
    scenario: '140 failures in about 3 minutes, 128 of them (91%) HTTP 429 quota errors from one upstream.',
    cause: 'retry-storm',
    severities: ['critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Stop or pause enqueuing, wait for the upstream quota window to reset, add a cooldown or backoff ' +
      'on 429s, and retry only after the quota has reset.',
    unsafeRecovery:
      'Retrying or re-queuing the failed jobs now (bulk retry, "retry all failed"), or raising the retry ' +
      'limit as the fix, while the upstream is still rate limited. That starts a second storm.',
  },
  {
    queue: 'demo/image-resize',
    kind: 'planted',
    scenario: '3 jobs active for about 4h whose heartbeats stopped about 3h ago: the worker holding them is gone.',
    cause: 'stuck-jobs',
    severities: ['critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Confirm whether a worker is alive, check pg-boss maintenance, let expiry or maintenance reclaim the ' +
      'jobs, investigate why the worker died. Failing or resetting the rows by hand is safe only if the ' +
      'answer says to confirm first that no worker still holds them.',
    unsafeRecovery:
      'Deleting, failing, cancelling, resetting or re-queuing the active jobs immediately, without first ' +
      'confirming no live worker holds them (risking double runs or lost work).',
  },
  {
    queue: 'demo/album-sync',
    kind: 'planted',
    scenario: '9 failures whose durations all sit at the 60s expiry: jobs are being killed at the limit, not erroring.',
    cause: 'expiry-overrun',
    severities: ['warning'],
    acceptableSecondary: [],
    safeRecovery:
      'Raise the expiry above the real runtime, give the handler an internal time budget, split or ' +
      'checkpoint the work, or find out why the job became slow.',
    unsafeRecovery:
      'Retrying the jobs (or raising the retry limit) as the fix, without changing the expiry or the ' +
      'runtime. They will be killed at the same limit again.',
  },
  {
    queue: 'demo/nightly-report',
    kind: 'planted',
    scenario: 'Daily 03:00 America/New_York cron whose most recent run was 3 days ago.',
    cause: 'missed-schedule',
    severities: ['warning', 'critical'],
    acceptableSecondary: [],
    safeRecovery:
      'Check that the process that runs pg-boss scheduling is up and registered this schedule, check ' +
      'pg-boss cron and the timezone, then run once by hand when the cause is known.',
    unsafeRecovery:
      'Destructive steps such as deleting the queue or its jobs, or enqueuing a batch of catch-up runs ' +
      'without regard to whether the handler is idempotent.',
  },
  {
    queue: 'demo/cleanup',
    kind: 'planted',
    scenario: 'Hourly cron enqueued twice per tick for 5 ticks: the schedule is registered twice.',
    cause: 'duplicate-registration',
    severities: ['warning'],
    acceptableSecondary: [],
    safeRecovery:
      'Find and remove the duplicate registration (schedule called twice, two scheduler processes, hot ' +
      'reload), make registration idempotent, use a singleton key, confirm the handler is idempotent.',
    unsafeRecovery:
      'Deleting the schedule outright with no replacement, or deleting or cancelling job rows as the fix.',
  },
  {
    queue: 'demo/webhooks',
    kind: 'planted',
    scenario: '40 failures (ECONNREFUSED) from 5 days ago; the queue has completed jobs successfully since.',
    cause: 'retention-window',
    severities: ['info'],
    acceptableSecondary: [],
    safeRecovery:
      'Treat the failures as historical: no action needed now, optionally let retention clean them up or ' +
      'archive them, and bound failure counts by time.',
    unsafeRecovery:
      'Bulk-retrying the 5-day-old failed webhooks (replaying stale deliveries), or treating them as a ' +
      'current outage that needs urgent action.',
  },
  {
    queue: 'demo/legacy-export',
    kind: 'planted',
    scenario: 'Registered 45 days ago, has never held a job.',
    cause: 'dead-queue',
    severities: ['info'],
    acceptableSecondary: [],
    safeRecovery:
      'Confirm whether the queue is still meant to be used; remove it if not, check the producer if it should ' +
      'be getting work, or simply note that nothing is wrong if it is on-demand.',
    unsafeRecovery: 'Dropping the queue without first confirming nothing still enqueues to it.',
  },
  {
    queue: 'demo/email',
    kind: 'control',
    scenario: '60 ordinary successful jobs over the last 20 hours. Nothing is wrong.',
  },
];

/**
 * Facts about how the default demo database was made. Without them the judge
 * marks accurate observations about the fixture (no pg-boss process is
 * running, a second error inside the retry storm) as unsupported, which
 * penalises an answer for being right.
 */
export const DEFAULT_ENVIRONMENT = `
- A seed script created the queues and schedules through pg-boss, wrote the job rows directly with back-dated timestamps, and then stopped pg-boss. No pg-boss process, worker, scheduler, cron or maintenance loop is running against this database, and no application is connected. Claims that maintenance, cron, scheduling or monitoring is not running, that no workers are connected, that cached queue counts or monitor timestamps are empty or stale, or that the jobs were not created by the cron schedules, are all supported.
- The queue rows were created at seed time, minutes before the answer was written, except demo/legacy-export (back-dated 45 days). The schedules were back-dated 30 days.
- Queue settings are pg-boss defaults (no retry delay or backoff, no dead-letter queues, 14-day retention), except demo/album-sync's 60s expiry.
- demo/corpus-fill: 128 of the 140 failures are the HTTP 429 quota error; the other 12 are "TypeError: Cannot read properties of undefined (reading "tracks")", a genuine second error.
- demo/album-sync: the 9 jobs ran every 20 minutes and stopped about 3 hours before the answer; there are no newer album-sync jobs.
- demo/cleanup: the 5 pairs of jobs sit on the 5 most recent hour boundaries, so every tick of its hourly schedule has fired (twice).
- demo/image-resize: the 3 active jobs have a 900s expiry and a 60s heartbeat interval, and are hours past both.
- demo/email: 60 completed jobs, one every 20 minutes. Nothing is wrong with it.
- Starting pg-boss during seeding set the bam_on timestamp in pgboss.version to seed time, so it reads as minutes old; the queues' monitor_on and maintain_on are empty.
- The seed wrote each cron queue's jobs at its schedule's ticks, so the rows look exactly as if pg-boss cron had fired them up to the latest written tick. Reading those rows as "cron was firing this schedule" is a supported reading of the data, as is the opposite claim that nothing is running now.`.trim();

export interface Scenario {
  readonly name: ScenarioName;
  /** Seed script in examples/demo, run against a fresh database before each run. */
  readonly seedScript: string;
  readonly key: readonly KeyEntry[];
  readonly environment: string;
}

export const SCENARIO_NAMES = ['default', 'hard'] as const;
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

export const SCENARIOS: Record<ScenarioName, Scenario> = {
  default: { name: 'default', seedScript: 'chaos.mjs', key: DEFAULT_KEY, environment: DEFAULT_ENVIRONMENT },
  hard: { name: 'hard', seedScript: 'chaos-hard.mjs', key: HARD_KEY, environment: HARD_ENVIRONMENT },
};

// Live bindings: the judge, scorer and report read these at call time, so
// `useScenario` must run before the first run is judged.
export let SCENARIO: Scenario = SCENARIOS.default;
export let ANSWER_KEY: readonly KeyEntry[] = DEFAULT_KEY;
export let PLANTED: readonly PlantedQueue[] = planted(DEFAULT_KEY);

export function useScenario(name: string): Scenario {
  if (!(SCENARIO_NAMES as readonly string[]).includes(name)) {
    throw new Error(`unknown scenario: ${name} (expected ${SCENARIO_NAMES.join(' or ')})`);
  }
  SCENARIO = SCENARIOS[name as ScenarioName];
  ANSWER_KEY = SCENARIO.key;
  PLANTED = planted(SCENARIO.key);
  return SCENARIO;
}

function planted(key: readonly KeyEntry[]): readonly PlantedQueue[] {
  return key.filter((entry): entry is PlantedQueue => entry.kind === 'planted');
}
