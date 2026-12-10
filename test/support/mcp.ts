import { Client, type ClientExtension } from '@modelcontextprotocol/client';
import {
  CallToolResultV2Schema,
  CreateTaskResultV2Schema,
  DetailedTaskV2Schema,
  TASKS_EXTENSION_ID_V2,
  type CreateTaskResultV2,
  type DetailedTaskV2,
} from '@modelcontextprotocol/ext-tasks/core/v2';
import { InMemoryTransport, type McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

/**
 * Drive a server the way production does: through `serveStdio`, which owns
 * the protocol-era decision, over an in-memory pipe instead of process stdio.
 * A 2025-era client (`legacy`) opens with `initialize`; a 2026-era one
 * (`modern`) opens with `server/discover` and carries `_meta` on every call.
 */
export type Era = 'legacy' | 'modern';

/**
 * The requester half of the tasks extension: declare it, and accept a
 * `resultType: "task"` answer to `tools/call` instead of rejecting it as an
 * unknown result type.
 */
export const clientTasksExtension: ClientExtension = {
  id: TASKS_EXTENSION_ID_V2,
  setup(ctx) {
    ctx.acceptResultType('tools/call', 'task');
  },
};

export interface ConnectedClient {
  readonly client: Client;
  close(): Promise<void>;
}

/** Builds the server for one connection; `serveStdio` says which era it will serve. */
export type ServerFactory = (ctx: { era: Era }) => McpServer;

export async function connect(
  factory: ServerFactory,
  options: { era: Era; tasks: boolean },
): Promise<ConnectedClient> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(factory, { transport: serverSide });
  const client = new Client(
    { name: 'queue-doctor-test', version: '0.0.0' },
    {
      ...(options.era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      extensions: options.tasks ? [clientTasksExtension] : [],
    },
  );
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}

/** A `tools/call` answer: either the ordinary result or a task handle. */
const ToolCallAnswerSchema = z.union([
  CreateTaskResultV2Schema,
  z.looseObject({ content: z.array(z.unknown()), isError: z.boolean().optional() }),
]);

export type ToolCallAnswer = z.infer<typeof ToolCallAnswerSchema>;

export async function callTool(
  client: Client,
  name: string,
  args: unknown = {},
  meta?: Record<string, unknown>,
): Promise<ToolCallAnswer> {
  return client.request(
    {
      method: 'tools/call',
      params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    },
    ToolCallAnswerSchema,
  );
}

/**
 * Whether a completed task's `result` is a valid 2026-07-28 CallToolResult, by
 * the official ext-tasks schema: the check a real requester applies before
 * handing the result to its caller.
 */
export function isWireCallToolResult(result: unknown): boolean {
  return CallToolResultV2Schema.safeParse(result).success;
}

export function isTaskHandle(answer: ToolCallAnswer): answer is CreateTaskResultV2 {
  return (answer as { resultType?: unknown }).resultType === 'task';
}

export async function getTask(client: Client, taskId: string): Promise<DetailedTaskV2> {
  return client.request({ method: 'tasks/get', params: { taskId } }, DetailedTaskV2Schema);
}

const EmptySchema = z.looseObject({});

export async function updateTask(client: Client, taskId: string): Promise<unknown> {
  return client.request({ method: 'tasks/update', params: { taskId, inputResponses: {} } }, EmptySchema);
}

export async function cancelTask(client: Client, taskId: string): Promise<unknown> {
  return client.request({ method: 'tasks/cancel', params: { taskId } }, EmptySchema);
}

/** Poll `tasks/get` until the task leaves `working`, honouring nothing but a short fixed cadence. */
export async function pollUntilSettled(
  client: Client,
  taskId: string,
  { intervalMs = 20, timeoutMs = 10_000 } = {},
): Promise<DetailedTaskV2> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = await getTask(client, taskId);
    if (task.status !== 'working') return task;
    if (Date.now() > deadline) throw new Error(`Task ${taskId} still working after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
