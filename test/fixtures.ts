import { EMPTY_CORRELATION } from '../src/logs/types.js';
import type { Snapshot } from '../src/diagnose/types.js';
import type {
  FailedJob,
  FailureBreakdown,
  QueueConfig,
  QueueSummary,
  ScheduleStatus,
  SchemaProbe,
  StuckJob,
} from '../src/queue/types.js';

export const NOW = '2026-08-05T12:00:00.000Z';

export function isoAgo(seconds: number, from: string = NOW): string {
  return new Date(Date.parse(from) - seconds * 1000).toISOString();
}

export function queueConfig(overrides: Partial<QueueConfig> = {}): QueueConfig {
  return {
    queue: 'app/queue',
    policy: 'standard',
    retryLimit: 2,
    expireSeconds: 900,
    deleteAfterSeconds: 14 * 24 * 3600,
    deadLetter: null,
    createdAt: isoAgo(90 * 24 * 3600),
    ...overrides,
  };
}

export function queueSummary(overrides: Partial<QueueSummary> = {}): QueueSummary {
  const queue = overrides.queue ?? 'app/queue';
  return {
    queue,
    created: 0,
    retry: 0,
    active: 0,
    stuckActive: 0,
    completedInWindow: 10,
    failedInWindow: 0,
    cancelledInWindow: 0,
    totalRows: 10,
    failedAllTime: 0,
    oldestActiveAgeSeconds: null,
    newestCreatedAt: isoAgo(600),
    config: queueConfig({ queue }),
    internal: false,
    ...overrides,
  };
}

export function failureBreakdown(overrides: Partial<FailureBreakdown> = {}): FailureBreakdown {
  return {
    queue: 'app/queue',
    total: 0,
    topErrors: [],
    buckets: [],
    firstAt: null,
    lastAt: null,
    ...overrides,
  };
}

export function failedJob(overrides: Partial<FailedJob> = {}): FailedJob {
  return {
    id: 'job-1',
    queue: 'app/queue',
    createdAt: isoAgo(3600),
    startedAt: isoAgo(3590),
    failedAt: isoAgo(3580),
    retryCount: 2,
    retryLimit: 2,
    durationSeconds: 10,
    errorMessage: 'boom',
    ...overrides,
  };
}

export function stuckJob(overrides: Partial<StuckJob> = {}): StuckJob {
  return {
    id: 'stuck-1',
    queue: 'app/queue',
    startedAt: isoAgo(4 * 3600),
    activeSeconds: 4 * 3600,
    expireSeconds: 900,
    heartbeatAgeSeconds: null,
    heartbeatSeconds: null,
    ...overrides,
  };
}

export function scheduleStatus(overrides: Partial<ScheduleStatus> = {}): ScheduleStatus {
  return {
    queue: 'app/cron',
    key: '',
    cron: '0 3 * * *',
    timezone: 'UTC',
    updatedAt: isoAgo(30 * 24 * 3600),
    createdAt: isoAgo(30 * 24 * 3600),
    lastFiredAt: isoAgo(3 * 24 * 3600),
    expectedPreviousAt: isoAgo(9 * 3600),
    nextExpectedAt: isoAgo(-15 * 3600),
    latenessSeconds: 9 * 3600,
    missed: true,
    tooNewToJudge: false,
    cronError: null,
    ...overrides,
  };
}

export const FULL_CAPABILITIES = {
  retainsFinishedJobs: true,
  jobExpiry: true,
  heartbeats: true,
  schedules: true,
  queueConfig: true,
  firingHistory: true,
} as const;

export function schemaProbe(overrides: Partial<SchemaProbe> = {}): SchemaProbe {
  return {
    backend: 'pg-boss',
    capabilities: FULL_CAPABILITIES,
    schema: 'pgboss',
    tables: ['job', 'queue', 'schedule', 'version'],
    schemaVersion: 37,
    dialect: {
      id: 'pgboss-v11plus',
      label: 'pg-boss v10+ (single-table, snake_case)',
      supported: true,
      versionVerified: true,
      verifiedAgainst: [{ schemaVersion: 37, release: '12.27.0' }],
    },
    features: ['createdOn', 'expireSeconds', 'heartbeatOn'],
    hasQueueTable: true,
    hasScheduleTable: true,
    supported: true,
    reason: 'ok',
    limitations: [],
    ...overrides,
  };
}

export function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    now: NOW,
    windowSeconds: 24 * 3600,
    stuckAfterSeconds: 2 * 3600,
    probe: schemaProbe(),
    queues: [],
    failures: [],
    stuck: [],
    schedules: [],
    duplicateFirings: [],
    recentFailedJobs: [],
    logs: EMPTY_CORRELATION,
    ...overrides,
  };
}

/** Minute-resolution buckets summing to `total`, `perMinute` at a time. */
export function evenBuckets(total: number, perMinute: number, startAgoSeconds = 7200) {
  const buckets = [];
  let remaining = total;
  let minute = 0;
  while (remaining > 0) {
    const count = Math.min(perMinute, remaining);
    buckets.push({
      bucketStart: isoAgo(startAgoSeconds - minute * 60),
      count,
    });
    remaining -= count;
    minute += 1;
  }
  return buckets;
}
