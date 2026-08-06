import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { QueueDoctorConfig } from '../config.js';
import { collectSnapshot, diagnose } from '../diagnose/engine.js';
import { serializeError, type Logger } from '../logger.js';
import type { LogProvider } from '../logs/types.js';
import { UnsupportedSchemaError } from '../pgboss/adapter.js';
import type { QueueAdapter } from '../queue/types.js';
import { evaluateSchedules } from '../pgboss/schedule.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';

export interface ToolDeps {
  readonly adapter: QueueAdapter;
  readonly config: QueueDoctorConfig;
  readonly logger: Logger;
  readonly logProvider: LogProvider;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

function jsonResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/**
 * Turn a thrown error into something the caller can act on.
 *
 * An unsupported schema is not an unexpected failure — it is the probe working
 * — so it comes back with the full probe attached rather than a bare message.
 * The agent can then tell "your pg-boss is too old" apart from "the database
 * is down", which are very different next steps.
 */
function errorResult(err: unknown, logger: Logger, event: string): ToolResult {
  if (err instanceof UnsupportedSchemaError) {
    logger.warn('Tool call against an unsupported schema', {
      event: `${event}.unsupported_schema`,
      dialect: err.probe.dialect?.id ?? null,
    });
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: 'unsupported_schema',
              reason: err.probe.reason,
              probe: err.probe,
              hint: 'Call server_info for the full picture of what was found.',
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  logger.error('Tool call failed', { event: `${event}.failed`, err: serializeError(err) });
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            error: 'tool_failed',
            message: err instanceof Error ? err.message : String(err),
          },
          null,
          2,
        ),
      },
    ],
  };
}

/** Wrap a handler so no tool can throw past the MCP boundary. */
function guard(
  logger: Logger,
  event: string,
  handler: () => Promise<ToolResult>,
): () => Promise<ToolResult> {
  return async () => {
    try {
      return await handler();
    } catch (err) {
      return errorResult(err, logger, event);
    }
  };
}

const hoursSchema = z.number().int().min(1).max(720);
const minutesSchema = z.number().int().min(1).max(60 * 24 * 30);

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const { adapter, config, logger, logProvider } = deps;

  server.registerTool(
    'server_info',
    {
      title: 'Server info',
      description:
        "Report queue-doctor's configuration, database connectivity, and the detected pg-boss schema — " +
        'including which dialect matched, whether that schema version has been verified, and any reduced ' +
        'capabilities. Call this first whenever another tool returns an unexpected or empty result.',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(logger, 'tool.server_info', async () => {
      const configuration = {
        schema: config.schema,
        statementTimeoutMs: config.statementTimeoutMs,
        maxRows: config.maxRows,
        // Reported so an operator can confirm an override actually took
        // effect. A threshold you believe you changed but did not is worse
        // than one you never touched — the rule keeps firing and the setting
        // looks like it should have stopped it.
        thresholds: {
          effective: config.thresholds,
          overridden: config.overriddenThresholds,
          ...(config.overriddenThresholds.length === 0
            ? {
                hint:
                  'Defaults are tuned to one production queue. Override any of them with JSON in ' +
                  'QUEUE_DOCTOR_THRESHOLDS, e.g. {"stormMinFailures":50,"idleQueueSeconds":2592000}.',
              }
            : {}),
        },
        logCorrelation: logProvider.configured
          ? { provider: logProvider.name, enabled: true }
          : {
              provider: 'none',
              enabled: false,
              hint:
                'Set QUEUE_DOCTOR_AXIOM_TOKEN, QUEUE_DOCTOR_AXIOM_DATASET and QUEUE_DOCTOR_AXIOM_ORG_ID ' +
                'to have findings quote the application log lines behind a failure.',
            },
      };
      try {
        const schemaProbe = await adapter.probeSchema();
        return jsonResult({
          server: { name: SERVER_NAME, version: SERVER_VERSION },
          adapter: adapter.name,
          configuration,
          database: { reachable: true },
          schemaProbe,
        });
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  server: { name: SERVER_NAME, version: SERVER_VERSION },
                  adapter: adapter.name,
                  configuration,
                  database: {
                    reachable: false,
                    error: err instanceof Error ? err.message : String(err),
                  },
                },
                null,
                2,
              ),
            },
          ],
        };
      }
    }),
  );

  // Handlers that take arguments are registered directly: `registerTool` types
  // the callback from the input schema, so they catch their own errors through
  // `errorResult` rather than going through the argument-free `guard`.
  server.registerTool(
    'queue_overview',
    {
      title: 'Queue overview',
      description:
        'Per-queue health snapshot: job counts by state, jobs stuck active, completions and failures in ' +
        "the window, and each queue's configured expiry, retention and retry limit. Failed counts are " +
        'reported both within the window and all-time, because the two disagreeing is itself diagnostic.',
      inputSchema: {
        windowHours: hoursSchema.default(24).describe('How far back to count completions and failures.'),
        stuckAfterMinutes: minutesSchema
          .default(120)
          .describe('Active duration past which a job counts as stuck.'),
        includeInternal: z
          .boolean()
          .default(false)
          .describe("Include pg-boss's own internal queues."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ windowHours, stuckAfterMinutes, includeInternal }) => {
      try {
        const queues = await adapter.queueOverview({
          windowSeconds: windowHours * 3600,
          stuckAfterSeconds: stuckAfterMinutes * 60,
        });
        const visible = includeInternal ? queues : queues.filter((queue) => !queue.internal);
        return jsonResult({
          windowHours,
          stuckAfterMinutes,
          queueCount: visible.length,
          queues: visible,
        });
      } catch (err) {
        return errorResult(err, logger, 'tool.queue_overview');
      }
    },
  );

  server.registerTool(
    'failed_jobs',
    {
      title: 'Failed jobs',
      description:
        'Jobs that failed within the window, newest first, with the error message pulled from each ' +
        "job's output. Bounded on when the job finished — not on the row merely being in the failed " +
        'state — so results reflect what broke recently rather than everything still inside the ' +
        "queue's retention period.",
      inputSchema: {
        windowHours: hoursSchema.default(24),
        queue: z.string().min(1).optional().describe('Restrict to a single queue.'),
        limit: z.number().int().min(1).max(500).default(50),
        groupByError: z
          .boolean()
          .default(true)
          .describe('Also return a per-queue breakdown of error frequency and timing.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ windowHours, queue, limit, groupByError }) => {
      try {
        const windowSeconds = windowHours * 3600;
        const jobs = await adapter.failedJobs({ windowSeconds, queue, limit });
        const breakdown = groupByError ? await adapter.failureBreakdown(windowSeconds) : undefined;
        return jsonResult({
          windowHours,
          queue: queue ?? null,
          returned: jobs.length,
          jobs,
          ...(breakdown === undefined
            ? {}
            : {
                breakdown: queue === undefined ? breakdown : breakdown.filter((b) => b.queue === queue),
              }),
        });
      } catch (err) {
        return errorResult(err, logger, 'tool.failed_jobs');
      }
    },
  );

  server.registerTool(
    'stuck_jobs',
    {
      title: 'Stuck jobs',
      description:
        'Jobs that have been active longer than a threshold, with age, configured expiry, and — where ' +
        'the schema supports heartbeats — how long since the worker last checked in. A stale heartbeat ' +
        'distinguishes an abandoned job from a merely slow one.',
      inputSchema: {
        olderThanMinutes: minutesSchema.default(120),
        limit: z.number().int().min(1).max(500).default(50),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ olderThanMinutes, limit }) => {
      try {
        const jobs = await adapter.stuckJobs({
          olderThanSeconds: olderThanMinutes * 60,
          limit,
        });
        return jsonResult({ olderThanMinutes, returned: jobs.length, jobs });
      } catch (err) {
        return errorResult(err, logger, 'tool.stuck_jobs');
      }
    },
  );

  server.registerTool(
    'schedule_status',
    {
      title: 'Schedule status',
      description:
        "Every cron schedule pg-boss has registered, with its expression, timezone, last observed firing, " +
        'and the previous and next firings the expression implies. Expectations are derived from the ' +
        'schedule table itself, so no configuration is needed.',
      inputSchema: {
        graceMinutes: z
          .number()
          .int()
          .min(0)
          .max(1440)
          .default(15)
          .describe('Slack allowed before a schedule counts as missed.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ graceMinutes }) => {
      try {
        const [schedules, now] = await Promise.all([adapter.schedules(), adapter.now()]);
        if (schedules.length === 0) {
          return jsonResult({
            schedules: [],
            note: 'No cron schedules are registered in this pg-boss instance.',
          });
        }
        const lastFired = await adapter.lastFiredAt(schedules.map((s) => s.queue));
        const evaluated = evaluateSchedules({
          schedules,
          lastFired,
          now,
          graceSeconds: graceMinutes * 60,
        });
        return jsonResult({
          now: now.toISOString(),
          graceMinutes,
          scheduleCount: evaluated.length,
          schedules: evaluated,
        });
      } catch (err) {
        return errorResult(err, logger, 'tool.schedule_status');
      }
    },
  );

  server.registerTool(
    'missed_schedules',
    {
      title: 'Missed schedules',
      description:
        'Only the cron schedules whose most recent firing is older than their expression implies. ' +
        'Schedules registered more recently than their last expected tick are excluded, since they ' +
        'cannot have missed it.',
      inputSchema: {
        graceMinutes: z.number().int().min(0).max(1440).default(15),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ graceMinutes }) => {
      try {
        const [schedules, now] = await Promise.all([adapter.schedules(), adapter.now()]);
        const lastFired = await adapter.lastFiredAt(schedules.map((s) => s.queue));
        const evaluated = evaluateSchedules({
          schedules,
          lastFired,
          now,
          graceSeconds: graceMinutes * 60,
        });
        const missed = evaluated.filter((schedule) => schedule.missed);
        return jsonResult({
          now: now.toISOString(),
          checked: evaluated.length,
          missedCount: missed.length,
          missed,
          suppressedAsTooNew: evaluated.filter((s) => s.tooNewToJudge).map((s) => s.queue),
          unparseableCron: evaluated
            .filter((s) => s.cronError !== null)
            .map((s) => ({ queue: s.queue, cron: s.cron, error: s.cronError })),
        });
      } catch (err) {
        return errorResult(err, logger, 'tool.missed_schedules');
      }
    },
  );

  server.registerTool(
    'job_detail',
    {
      title: 'Job detail',
      description:
        "One job's full record: state, timestamps, retry counters, configured expiry and dead-letter " +
        'queue, computed duration, and its payload and output. Use this to read the actual error behind ' +
        'a failure surfaced by another tool.',
      inputSchema: {
        jobId: z.string().min(1).describe('The job id, as reported by failed_jobs or stuck_jobs.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ jobId }) => {
      try {
        const job = await adapter.jobDetail(jobId);
        if (job === null) {
          return jsonResult({
            found: false,
            jobId,
            note:
              'No job with that id. pg-boss deletes finished jobs once their retention period elapses, ' +
              'so an id from an older report may simply be gone.',
          });
        }
        return jsonResult({ found: true, job });
      } catch (err) {
        return errorResult(err, logger, 'tool.job_detail');
      }
    },
  );

  server.registerTool(
    'diagnose',
    {
      title: 'Diagnose',
      description:
        'Run the whole diagnosis catalog and return ranked findings — retry storms, expiry overruns, ' +
        'stuck or abandoned workers, missed schedules, duplicate cron registration, retention-window ' +
        'confusion, and idle queues. Each finding carries the evidence it was drawn from and recovery ' +
        'steps ordered safest-first. This is the tool to reach for when the question is "what is wrong?".',
      inputSchema: {
        windowHours: hoursSchema.default(24),
        stuckAfterMinutes: minutesSchema.default(120),
        graceMinutes: z.number().int().min(0).max(1440).default(15),
        includeInfo: z
          .boolean()
          .default(true)
          .describe('Include informational findings that prevent misreadings but are not breakage.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ windowHours, stuckAfterMinutes, graceMinutes, includeInfo }) => {
      try {
        const snapshot = await collectSnapshot(adapter, {
          windowSeconds: windowHours * 3600,
          stuckAfterSeconds: stuckAfterMinutes * 60,
          scheduleGraceSeconds: graceMinutes * 60,
          logProvider,
        });
        const result = diagnose(snapshot, config.thresholds);
        const findings = includeInfo
          ? result.findings
          : result.findings.filter((finding) => finding.severity !== 'info');

        return jsonResult({
          now: snapshot.now,
          windowHours,
          summary: result.summary,
          logs: {
            provider: snapshot.logs.provider,
            configured: snapshot.logs.configured,
            ok: snapshot.logs.ok,
            error: snapshot.logs.error,
          },
          schema: {
            dialect: snapshot.probe.dialect?.id ?? null,
            schemaVersion: snapshot.probe.schemaVersion,
            versionVerified: snapshot.probe.dialect?.versionVerified ?? false,
            limitations: snapshot.probe.limitations,
          },
          findings,
        });
      } catch (err) {
        return errorResult(err, logger, 'tool.diagnose');
      }
    },
  );
}
