import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { QueueDoctorConfig } from '../config.js';
import { serializeError, type Logger } from '../logger.js';
import type { QueueAdapter } from '../pgboss/types.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';

export interface ServerInfoDeps {
  readonly adapter: QueueAdapter;
  readonly config: QueueDoctorConfig;
  readonly logger: Logger;
}

/**
 * The smoke tool: can this server reach the database, and is the schema it
 * found one it can actually reason about?
 *
 * It exists before any diagnosis tool on purpose. "The tool returned nothing"
 * and "the tool cannot see your queue" look identical to an agent, and the
 * second is a configuration problem the agent could fix if only it were told.
 */
export function registerServerInfoTool(server: McpServer, deps: ServerInfoDeps): void {
  server.registerTool(
    'server_info',
    {
      title: 'Server info',
      description:
        'Report queue-doctor\'s configuration, database connectivity, and the detected pg-boss schema — ' +
        'including whether that schema is supported. Call this first when any other tool returns an ' +
        'unexpected or empty result.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // Configuration is reported even when the probe fails — knowing which
      // schema was searched is usually the answer.
      const configuration = {
        schema: deps.config.schema,
        statementTimeoutMs: deps.config.statementTimeoutMs,
        maxRows: deps.config.maxRows,
      };

      try {
        const schemaProbe = await deps.adapter.probeSchema();
        deps.logger.debug('server_info probe complete', {
          event: 'tool.server_info.ok',
          supported: schemaProbe.supported,
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  server: { name: SERVER_NAME, version: SERVER_VERSION },
                  adapter: deps.adapter.name,
                  configuration,
                  database: { reachable: true },
                  schemaProbe,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        deps.logger.error('server_info probe failed', {
          event: 'tool.server_info.failed',
          err: serializeError(err),
        });

        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  server: { name: SERVER_NAME, version: SERVER_VERSION },
                  adapter: deps.adapter.name,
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
    },
  );
}
