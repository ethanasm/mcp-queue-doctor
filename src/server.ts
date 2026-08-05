import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { QueueDoctorConfig } from './config.js';
import type { Logger } from './logger.js';
import type { QueueAdapter } from './pgboss/types.js';
import { registerServerInfoTool } from './tools/server-info.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';

export interface BuildServerDeps {
  readonly adapter: QueueAdapter;
  readonly config: QueueDoctorConfig;
  readonly logger: Logger;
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
        'Start with server_info if results look wrong or empty.',
    },
  );

  registerServerInfoTool(server, deps);

  return server;
}
