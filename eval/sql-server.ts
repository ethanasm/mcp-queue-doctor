/**
 * The raw-SQL baseline, as a stdio MCP server with one tool.
 *
 * It lives in the eval, not in `src/tools/`, because it is not part of
 * queue-doctor: it is what an agent has without it. It goes through the same
 * `ReadOnlyDb` guard and the same session-level read-only setting as the
 * server, so the baseline has the same access and the same safety.
 *
 * Run with EVAL_SQL_DATABASE_URL set. Nothing is written to stdout except
 * the MCP stream.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import pg from 'pg';
import { z } from 'zod';

import { ReadOnlyDb } from '../src/db/readonly.js';

export const SQL_MAX_ROWS = 200;
export const SQL_TIMEOUT_MS = 5_000;
/** Same per-result ceiling the API backend applies to every tool result. */
export const SQL_MAX_CHARS = 40_000;

const databaseUrl = process.env.EVAL_SQL_DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === '') {
  process.stderr.write('EVAL_SQL_DATABASE_URL is required\n');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: databaseUrl,
  application_name: 'queue-doctor-eval-baseline',
  options: '-c default_transaction_read_only=on',
  max: 2,
});
const db = new ReadOnlyDb(pool, { statementTimeoutMs: SQL_TIMEOUT_MS, maxRows: SQL_MAX_ROWS });

// A factory, because `serveStdio` decides per connection whether to speak the
// 2026-07-28 revision or the 2025 family, the same way `src/index.ts` does.
function buildServer(): McpServer {
  const server = new McpServer({ name: 'postgres', version: '0.0.0' });

  server.registerTool(
    'query',
    {
      description:
        'Run one read-only SQL statement against the Postgres database that holds the job queue and ' +
        `return the rows as JSON. The statement runs inside a READ ONLY transaction with a ` +
        `${SQL_TIMEOUT_MS / 1000} second statement timeout; at most ${SQL_MAX_ROWS} rows are returned, ` +
        'and `truncated` says whether there were more. Use information_schema or pg_catalog to explore ' +
        'the schema.',
      inputSchema: { sql: z.string().describe('A single SQL statement.') },
      annotations: { readOnlyHint: true },
    },
    async ({ sql }) => {
      try {
        const result = await db.query<Record<string, unknown>>(sql);
        let text = JSON.stringify({
          rowCount: result.rowCount,
          truncated: result.truncated,
          rows: result.rows,
        });
        if (text.length > SQL_MAX_CHARS) {
          text =
            text.slice(0, SQL_MAX_CHARS) +
            `\n…[truncated: ${text.length - SQL_MAX_CHARS} more characters]`;
        }
        return { content: [{ type: 'text' as const, text }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Query failed: ${(err as Error).message}` }],
        };
      }
    },
  );

  return server;
}

const stdio = serveStdio(buildServer);

const shutdown = (): void => {
  void stdio
    .close()
    .catch(() => undefined)
    .finally(() => void db.close().finally(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

