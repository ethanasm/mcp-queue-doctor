import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { QueueDoctorConfig } from './config.js';
import type { Logger } from './logger.js';
import type { LogProvider } from './logs/types.js';
import type { PgBossAdapter } from './pgboss/adapter.js';
import { registerTools } from './tools/index.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';

export interface BuildServerDeps {
  readonly adapter: PgBossAdapter;
  readonly config: QueueDoctorConfig;
  readonly logger: Logger;
  readonly logProvider: LogProvider;
}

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
        'specific queue or job; call `server_info` if any result looks wrong or empty.',
    },
  );

  registerTools(server, deps);

  return server;
}
