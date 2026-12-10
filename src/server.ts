import { McpServer } from '@modelcontextprotocol/server';

import type { QueueDoctorConfig } from './config.js';
import type { Logger } from './logger.js';
import type { LogProvider } from './logs/types.js';
import type { QueueAdapter } from './queue/types.js';
import { createTasksExtension } from './tasks/extension.js';
import type { TaskStore } from './tasks/store.js';
import { registerTools } from './tools/index.js';
import { registerWriteTools, WRITE_INSTRUCTIONS } from './tools/write.js';
import type { WriteToolDeps } from './write/index.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';

export interface BuildServerDeps {
  readonly adapter: QueueAdapter;
  readonly config: QueueDoctorConfig;
  readonly logger: Logger;
  readonly logProvider: LogProvider;
  /** Task state for task-backed tool calls; tests inject one to control time. */
  readonly taskStore?: TaskStore;
  /**
   * The protocol era this instance serves, as `serveStdio` reports it. Tasks
   * exist only in 2026-07-28, so a `legacy` instance is built without them.
   */
  readonly era?: 'legacy' | 'modern';
  /** Present only when writes were explicitly enabled. Absent, no write tool exists. */
  readonly writer?: WriteToolDeps | undefined;
}

/**
 * Tools that run as a Task (`io.modelcontextprotocol/tasks`) when the client
 * opts in. `diagnose` is the one worth polling: it fans out into every query
 * the catalog needs. The rest are single queries and stay synchronous.
 */
export const TASK_TOOLS: readonly string[] = ['diagnose'];

/**
 * Assemble the MCP server. Kept free of I/O and of transport concerns so tests
 * can build a server over a fake adapter and drive it through an in-memory
 * transport.
 */
export function buildServer(deps: BuildServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Diagnoses pg-boss job queues. Every tool is read-only: findings include the evidence they ' +
        'were drawn from and recommend recovery actions, but this server never mutates a queue. ' +
        'Start with `diagnose` to ask what is wrong; use the individual tools to drill into a ' +
        'specific queue or job; call `server_info` if any result looks wrong or empty.' +
        (deps.writer === undefined ? '' : WRITE_INSTRUCTIONS),
      extensions:
        deps.era === 'legacy'
          ? []
          : [createTasksExtension({ tools: TASK_TOOLS, logger: deps.logger, store: deps.taskStore })],
    },
  );

  registerTools(server, deps);
  if (deps.writer !== undefined) registerWriteTools(server, deps.writer, deps.era);

  return server;
}
