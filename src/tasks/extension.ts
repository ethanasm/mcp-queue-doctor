import { toJsonValue } from '@modelcontextprotocol/ext-tasks/core';
import {
  CancelTaskRequestV2Schema,
  GetTaskRequestV2Schema,
  hasTaskClientCapabilityV2,
  TASKS_EXTENSION_ID_V2,
  UpdateTaskRequestV2Schema,
  type ErrorV2,
} from '@modelcontextprotocol/ext-tasks/core/v2';
import {
  MissingRequiredClientCapabilityError,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type JSONRPCRequest,
  type Result,
  type ServerContext,
  type ServerExtension,
} from '@modelcontextprotocol/server';

import { runWithSignal } from '../db/cancellation.js';
import { serializeError, type Logger } from '../logger.js';
import { TaskStore, toCreateTaskResult, toWireTask, type TaskResult } from './store.js';

/**
 * The `io.modelcontextprotocol/tasks` extension (SEP-2663, protocol revision
 * 2026-07-28), server side, for a chosen set of tools.
 *
 * The SDK ships the seams (extension middleware on `tools/call`, custom
 * handlers for `tasks/*`, `resultType` pass-through) and
 * `@modelcontextprotocol/ext-tasks` ships the wire schemas and capability
 * check. Neither ships a task *provider*, so the lifecycle lives here, in two
 * small pieces: this file decides when a call becomes a task, and `store.ts`
 * holds the state.
 *
 * The design choice that keeps it small: a task-backed call runs the **same**
 * `tools/call` handler a synchronous call does (the middleware's `next`), just
 * without awaiting it before replying. So the result a client polls for has
 * the same content the synchronous call returns, and the tool itself has no
 * idea it is running as a task. (The one field added on the way out is the
 * `resultType` the SDK would have stamped on a synchronous 2026-07-28 reply.)
 *
 * Installed only on 2026-07-28 connections: `serveStdio` tells the factory
 * which era it is building for, and a 2025-era connection never sees the
 * extension, its capability, or a task handle, whatever `_meta` it sends.
 *
 * The fallback is the spec's own rule: a server MUST NOT return a task to a
 * client that did not declare the extension on that request. Anything that
 * didn't (a 2025-era client such as today's Claude Code or Codex, or a
 * 2026-era client without the extension) gets the ordinary synchronous result.
 */

export interface TasksExtensionOptions {
  /** Tools that run as a task when the client opts in. Every other tool stays synchronous. */
  readonly tools: readonly string[];
  readonly logger: Logger;
  /** Where task state lives. Injected by tests to control the clock and ids. */
  readonly store?: TaskStore | undefined;
}

const REQUIRED_CAPABILITY = {
  requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID_V2]: {} } },
};

/**
 * Whether this request is a 2026-07-28 request that declared the tasks
 * extension. The SDK lifts the reserved `_meta` keys onto
 * `ctx.mcpReq.envelope` before any handler runs. Requiring the protocol-version
 * key as well keeps tasks off 2025-era connections, whose requests carry no
 * envelope and whose clients would not know what a task handle is.
 */
export function clientDeclaredTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope === undefined ? null : toJsonValue(ctx.mcpReq.envelope);
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
  const meta = envelope as Readonly<Record<string, unknown>>;
  if (meta[PROTOCOL_VERSION_META_KEY] === undefined) return false;
  return hasTaskClientCapabilityV2({ _meta: envelope });
}

function requireDeclared(ctx: ServerContext): void {
  if (!clientDeclaredTasks(ctx)) throw new MissingRequiredClientCapabilityError(REQUIRED_CAPABILITY);
}

function toolNameOf(request: JSONRPCRequest): string | undefined {
  const name = (request.params as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Normalise a handler's result into the JSON object a completed task carries.
 *
 * `next` hands back the result *before* the SDK's wire encoding, which is
 * where a synchronous 2026-07-28 reply gets its `resultType: "complete"`. A
 * task's result is that same CallToolResult on the wire, and requesters
 * validate it as one (the ext-tasks client rejects it without the
 * discriminator), so it is stamped here.
 */
function toTaskResult(result: Result): TaskResult {
  const json = toJsonValue(result);
  const body: TaskResult =
    json !== null && typeof json === 'object' && !Array.isArray(json) ? (json as TaskResult) : {};
  return { ...body, resultType: 'complete' };
}

/**
 * Whether `tools/call` params are well-formed enough to start a task on.
 * Malformed params are a protocol error, which belongs on the call itself
 * (-32602 from the SDK), not deferred into a `failed` task.
 */
function wellFormedCall(request: JSONRPCRequest): boolean {
  const args = (request.params as { arguments?: unknown } | undefined)?.arguments;
  return args === undefined || (typeof args === 'object' && args !== null && !Array.isArray(args));
}

/**
 * `failed` is reserved for JSON-RPC errors. A tool that reports `isError` still
 * *completed*: that error is part of its result, not a protocol failure.
 */
function toTaskError(err: unknown): ErrorV2 {
  if (err instanceof ProtocolError) {
    const data = err.data === undefined ? undefined : toJsonValue(err.data);
    return { code: err.code, message: err.message, ...(data === undefined ? {} : { data }) };
  }
  return {
    code: ProtocolErrorCode.InternalError,
    message: err instanceof Error ? err.message : String(err),
  };
}

function notFound(taskId: string): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `Failed to retrieve task: Task not found or expired (${taskId})`,
  );
}

export function createTasksExtension(options: TasksExtensionOptions): ServerExtension {
  const taskTools = new Set(options.tools);
  const store = options.store ?? new TaskStore();
  const logger = options.logger.child({ extension: TASKS_EXTENSION_ID_V2 });

  return {
    id: TASKS_EXTENSION_ID_V2,
    setup(ext) {
      ext.capability({});

      ext.use('tools/call', async (request, ctx, next) => {
        const tool = toolNameOf(request);
        if (
          tool === undefined ||
          !taskTools.has(tool) ||
          !clientDeclaredTasks(ctx) ||
          !wellFormedCall(request)
        ) {
          return next(request, ctx);
        }

        const record = store.create(`Running ${tool}.`);
        if (record === undefined) {
          logger.warn('Task capacity reached; answering synchronously', {
            event: 'task.capacity_fallback',
            tool,
          });
          return next(request, ctx);
        }

        const { taskId } = record;
        logger.info('Task created', { event: 'task.created', tool, taskId });

        // The reply below ends this request, so the work must not hang off the
        // request's own abort signal: it gets the task's, which `tasks/cancel`
        // and expiry trigger.
        const taskCtx: ServerContext = {
          ...ctx,
          mcpReq: { ...ctx.mcpReq, signal: record.controller.signal },
        };
        // One handler for both outcomes, so a throw while recording success
        // (say, a result that will not serialise) still settles the task
        // instead of escaping as an unhandled rejection.
        void (async () => {
          try {
            // Queries inherit the task's signal from async context, so a
            // `tasks/cancel` or expiry stops the ones already running.
            const result = await runWithSignal(record.controller.signal, () =>
              next(request, taskCtx),
            );
            store.complete(taskId, toTaskResult(result), `${tool} finished.`);
            logger.info('Task completed', { event: 'task.completed', tool, taskId });
          } catch (err) {
            store.fail(taskId, toTaskError(err), `${tool} failed.`);
            logger.error('Task failed', { event: 'task.failed', tool, taskId, err: serializeError(err) });
          }
        })();

        return toCreateTaskResult(record);
      });

      ext.setRequestHandler(
        'tasks/get',
        { params: GetTaskRequestV2Schema.shape.params },
        ({ taskId }, ctx) => {
          requireDeclared(ctx);
          const record = store.get(taskId);
          if (record === undefined) throw notFound(taskId);
          return { ...toWireTask(record), resultType: 'complete' };
        },
      );

      // The SDK lifts `inputResponses` out of every inbound request's params
      // (it is the multi-round-trip field) onto `ctx.mcpReq.inputResponses`, so
      // the handler validates only what is left: the task id.
      ext.setRequestHandler(
        'tasks/update',
        { params: UpdateTaskRequestV2Schema.shape.params.pick({ taskId: true }) },
        ({ taskId }, ctx) => {
          requireDeclared(ctx);
          if (store.get(taskId) === undefined) throw notFound(taskId);
          // No task here ever asks for input, so no key can be outstanding and
          // the spec's rule applies to all of them: ignore, then acknowledge.
          return { resultType: 'complete' };
        },
      );

      ext.setRequestHandler(
        'tasks/cancel',
        { params: CancelTaskRequestV2Schema.shape.params },
        ({ taskId }, ctx) => {
          requireDeclared(ctx);
          if (store.get(taskId) === undefined) throw notFound(taskId);
          store.cancel(taskId);
          logger.info('Task cancel requested', { event: 'task.cancel', taskId });
          return { resultType: 'complete' };
        },
      );
    },
  };
}
