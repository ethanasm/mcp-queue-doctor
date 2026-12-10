import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

import { serializeError } from '../logger.js';
import type { WriteToolDeps } from '../write/index.js';
import {
  buildPlan,
  executePlan,
  InvalidWriteRequestError,
  PlanDriftError,
} from '../write/plan.js';
import type { JobAction, UnsupportedCapability, WritePlan } from '../write/types.js';

/**
 * The write tools: `retry_job`, `cancel_job`, `pause_queue`.
 *
 * Registered only when writes were enabled with `--allow-writes` and a
 * dedicated write connection; otherwise this module is never loaded into the
 * server and the tools do not exist. Every call that would change something
 * needs its own confirmation, through one of two mechanisms:
 *
 * - **Elicitation**, when the client declared it: the server asks the human
 *   directly, showing the exact plan, and executes only on an explicit accept.
 *   On a 2025-era connection that is a push-style `elicitation/create`
 *   request. On 2026-07-28 it is a multi-round-trip `input_required` result:
 *   the question goes back with the tool result, and the client retries the
 *   call with the answer. The round's `requestState` is a single-use token
 *   from the confirmation store, so the server never trusts state it did not
 *   mint, and the plan is re-checked under row locks as with any write.
 * - **A preview token** otherwise: the first call returns the plan and a
 *   single-use token; a second call carrying that token executes exactly that
 *   plan, re-checked under row locks.
 */

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

function result(value: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function unsupported(action: string, backend: string, capability: UnsupportedCapability): ToolResult {
  return result(
    {
      status: 'unsupported',
      action,
      backend,
      changed: [],
      reason: capability.reason,
      alternatives: capability.alternatives,
      note: 'Nothing was changed. This server does not approximate an action a backend cannot perform.',
    },
    true,
  );
}

/** The text a human reads before saying yes. Everything that will change, nothing vague. */
export function confirmationMessage(plan: WritePlan): string {
  const lines = [
    plan.summary,
    '',
    `Effect: ${plan.effect}`,
    `Target: database ${plan.target.database} on ${plan.target.host}:${plan.target.port} as ${plan.target.user}, schema ${plan.target.schema}`,
    `Rows that will change: ${plan.expectedChanges}`,
  ];
  for (const job of plan.willChange) {
    lines.push(
      `  - ${job.id} (${job.state}, attempts ${job.attempts ?? '?'}/${job.maxAttempts ?? '?'})` +
        (job.lastError === null ? '' : `: ${job.lastError}`),
    );
  }
  if (plan.willSkip.length > 0) {
    lines.push('Left alone:');
    for (const job of plan.willSkip) lines.push(`  - ${job.id}: ${job.reason}`);
  }
  if (plan.notFound.length > 0) lines.push(`Not found: ${plan.notFound.join(', ')}`);
  for (const warning of plan.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

/** The protocol era this server instance serves, as `serveStdio` reports it. */
export type WriteEra = 'legacy' | 'modern';

/**
 * Form elicitation as the client declared it. An empty `elicitation: {}`
 * means form mode, as the spec's backwards-compatibility rule says. On the
 * 2026-07-28 era capabilities arrive per request, in the `_meta` envelope.
 */
function clientSupportsFormElicitation(server: McpServer, era: WriteEra, ctx: ServerContext): boolean {
  const capabilities: ClientCapabilities | undefined =
    era === 'modern'
      ? // The published RequestMetaEnvelope type is empty; the key is the SDK's own constant.
        ((ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
          | ClientCapabilities
          | undefined)
      : server.server.getClientCapabilities();
  const elicitation = capabilities?.elicitation;
  if (elicitation === undefined) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

const CONFIRM_KEY = 'confirm';
const ConfirmAnswer = z.object({ confirm: z.boolean() });

function confirmationSchema(action: JobAction, plan: WritePlan) {
  return {
    type: 'object' as const,
    properties: {
      confirm: {
        type: 'boolean' as const,
        title: `${action === 'retry' ? 'Retry' : 'Cancel'} ${plan.expectedChanges} job(s) in ${plan.queue}`,
        description: 'Tick to apply exactly the change described above.',
        default: false,
      },
    },
    required: ['confirm'],
  };
}

export function registerWriteTools(server: McpServer, deps: WriteToolDeps, era: WriteEra = 'legacy'): void {
  const { backend, db, write, confirmations, logger } = deps;

  const jobIdsSchema = z
    .array(z.string().min(1))
    .min(1)
    .max(write.maxJobsPerCall)
    .describe(
      `Explicit job ids, at most ${write.maxJobsPerCall}. There is deliberately no "every job in the queue" ` +
        'selector: a bulk change has to be spelled out id by id.',
    );
  const tokenSchema = z
    .string()
    .min(1)
    .optional()
    .describe(
      'Only on the second call, after the human has approved the preview: the confirmationToken that ' +
        'preview returned. Never supply a token the human has not approved.',
    );

  async function execute(plan: WritePlan, via: 'elicitation' | 'token'): Promise<ToolResult> {
    try {
      const changed = await db.transact((sql) => executePlan(backend, sql, plan));
      logger.warn('Queue write executed', {
        event: 'write.executed',
        action: plan.action,
        backend: plan.backend,
        queue: plan.queue,
        jobIds: changed,
        confirmedVia: via,
        target: plan.target,
      });
      return result({
        status: 'executed',
        action: plan.action,
        backend: plan.backend,
        queue: plan.queue,
        confirmedVia: via,
        changedCount: changed.length,
        changed,
        effect: plan.effect,
        leftAlone: plan.willSkip.map((job) => ({ id: job.id, reason: job.reason })),
        notFound: plan.notFound,
      });
    } catch (err) {
      if (err instanceof PlanDriftError) {
        logger.warn('Queue write aborted: plan drifted', {
          event: 'write.aborted',
          action: plan.action,
          queue: plan.queue,
          details: err.details,
        });
        return result(
          { status: 'aborted', changed: [], message: err.message, details: err.details },
          true,
        );
      }
      logger.error('Queue write failed', { event: 'write.failed', err: serializeError(err) });
      return result(
        {
          status: 'failed',
          changed: [],
          message: err instanceof Error ? err.message : String(err),
          note: 'The write ran in one transaction and was rolled back. Nothing was changed.',
        },
        true,
      );
    }
  }

  /**
   * Second round of a 2026-07-28 elicitation: the client came back with the
   * user's answer and the `requestState` this server minted. The state is
   * redeemed whatever the answer, so a round can be answered once.
   */
  async function resumeElicitation(
    action: JobAction,
    args: { queue: string; jobIds: string[] },
    state: string,
    ctx: ServerContext,
  ): Promise<ToolResult> {
    const redeemed = confirmations.redeem(state, { action, queue: args.queue, jobIds: args.jobIds }, 'elicitation');
    if (!redeemed.ok) {
      return result(
        { status: 'confirmation_rejected', changed: [], reason: redeemed.reason, message: redeemed.message },
        true,
      );
    }
    const answer = acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_KEY, ConfirmAnswer);
    if (answer?.confirm === true) return execute(redeemed.plan, 'elicitation');
    const view = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    return result({
      status: 'declined',
      changed: [],
      elicitation: view.kind === 'elicit' ? view.action : 'missing',
      message: 'The user did not confirm. Nothing was changed.',
      plan: redeemed.plan,
    });
  }

  async function handleJobAction(
    action: JobAction,
    args: { queue: string; jobIds: string[]; confirmationToken?: string | undefined },
    ctx: ServerContext,
  ): Promise<ToolResult | InputRequiredResult> {
    try {
      const capabilities = await backend.capabilities();
      const capability = capabilities[action];
      if (!capability.supported) return unsupported(`${action}_job`, backend.name, capability);

      if (args.confirmationToken !== undefined) {
        const redeemed = confirmations.redeem(args.confirmationToken, {
          action,
          queue: args.queue,
          jobIds: args.jobIds,
        });
        if (!redeemed.ok) {
          return result(
            { status: 'confirmation_rejected', changed: [], reason: redeemed.reason, message: redeemed.message },
            true,
          );
        }
        return await execute(redeemed.plan, 'token');
      }

      const state = era === 'modern' ? ctx.mcpReq.requestState() : undefined;
      if (state !== undefined) {
        if (typeof state !== 'string') {
          return result({ status: 'confirmation_rejected', changed: [], reason: 'unknown', message: 'Malformed requestState.' }, true);
        }
        return await resumeElicitation(action, args, state, ctx);
      }

      const plan = await buildPlan({
        backend,
        capability,
        reader: db.reader,
        target: write.target,
        action,
        queue: args.queue,
        jobIds: args.jobIds,
      });

      if (plan.expectedChanges === 0) {
        return result({ status: 'nothing_to_do', changed: [], plan });
      }

      const elicit = clientSupportsFormElicitation(server, era, ctx);
      if (elicit && era === 'modern') {
        const { token } = confirmations.issue(plan, 'elicitation');
        return inputRequired({
          inputRequests: {
            [CONFIRM_KEY]: inputRequired.elicit({
              message: confirmationMessage(plan),
              requestedSchema: confirmationSchema(action, plan),
            }),
          },
          requestState: token,
        });
      }

      if (elicit) {
        try {
          const answer = await server.server.elicitInput({
            mode: 'form',
            message: confirmationMessage(plan),
            requestedSchema: confirmationSchema(action, plan),
          });
          if (answer.action === 'accept' && answer.content?.['confirm'] === true) {
            return await execute(plan, 'elicitation');
          }
          return result({
            status: 'declined',
            changed: [],
            elicitation: answer.action,
            message: 'The user did not confirm. Nothing was changed.',
            plan,
          });
        } catch (err) {
          // The client advertised elicitation but could not complete one. Fall
          // through to the token flow, which still needs a second, explicit call.
          logger.warn('Elicitation failed; falling back to a confirmation token', {
            event: 'write.elicitation_failed',
            err: serializeError(err),
          });
        }
      }

      const { token, expiresAt } = confirmations.issue(plan);
      return result({
        status: 'confirmation_required',
        changed: [],
        message: confirmationMessage(plan),
        plan,
        confirmation: {
          confirmationToken: token,
          expiresAt,
          singleUse: true,
          instructions:
            'Nothing has changed yet. Show this plan to the user. Only if they approve it, call this tool ' +
            'again with the same queue and jobIds plus this confirmationToken. The change is re-checked ' +
            'under row locks and aborted if anything moved since this preview.',
        },
      });
    } catch (err) {
      if (err instanceof InvalidWriteRequestError) {
        return result({ status: 'invalid_request', changed: [], message: err.message }, true);
      }
      logger.error('Write tool failed', { event: `write.${action}.failed`, err: serializeError(err) });
      return result(
        { status: 'failed', changed: [], message: err instanceof Error ? err.message : String(err) },
        true,
      );
    }
  }

  server.registerTool(
    'retry_job',
    {
      title: 'Retry failed jobs',
      description:
        `Give specific failed jobs one more attempt. WRITES to the queue (${backend.name}). Needs a ` +
        'confirmation per call: the first call returns a preview of exactly which jobs will change ' +
        '(or asks the user directly, if the client supports elicitation); nothing changes until confirmed. ' +
        'Check the failure cause first: retrying a rate-limit storm or a code bug just fails again.',
      inputSchema: {
        queue: z.string().min(1).describe('Queue (pg-boss) or task identifier (graphile-worker) the jobs belong to.'),
        jobIds: jobIdsSchema,
        confirmationToken: tokenSchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    (args, ctx) => handleJobAction('retry', args, ctx),
  );

  server.registerTool(
    'cancel_job',
    {
      title: 'Cancel jobs',
      description:
        `Stop specific jobs from running. WRITES to the queue (${backend.name}). On graphile-worker, which ` +
        'has no cancelled state, the jobs are marked permanently failed instead, and the preview says so. ' +
        'Needs a confirmation per call, exactly like retry_job.',
      inputSchema: {
        queue: z.string().min(1).describe('Queue (pg-boss) or task identifier (graphile-worker) the jobs belong to.'),
        jobIds: jobIdsSchema,
        confirmationToken: tokenSchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    (args, ctx) => handleJobAction('cancel', args, ctx),
  );

  server.registerTool(
    'pause_queue',
    {
      title: 'Pause queue',
      description:
        'Pausing a queue is not something pg-boss or graphile-worker can do from the database: whether a ' +
        'queue is worked is decided by the worker processes. This tool reports that for the configured ' +
        'backend, with what does work instead. It never changes anything.',
      inputSchema: {
        queue: z.string().min(1),
      },
      annotations: { ...WRITE_ANNOTATIONS, destructiveHint: false, idempotentHint: true },
    },
    async ({ queue }) => {
      try {
        const capabilities = await backend.capabilities();
        logger.info('pause_queue requested; not supported by backend', {
          event: 'write.pause_unsupported',
          queue,
          backend: backend.name,
        });
        return unsupported('pause_queue', backend.name, capabilities.pause);
      } catch (err) {
        return result(
          { status: 'failed', changed: [], message: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );
}

/** Appended to the server instructions only when the write tools are registered. */
export const WRITE_INSTRUCTIONS =
  ' EXCEPTION: this instance was started with writes enabled, so retry_job, cancel_job and pause_queue ' +
  'also exist and can change a queue. Each call that would change something needs the user to confirm ' +
  'that specific change: never confirm on their behalf, and diagnose before acting.';
