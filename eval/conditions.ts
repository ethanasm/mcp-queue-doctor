/**
 * The two things an agent can be handed.
 *
 * - queue-doctor: the real server, spawned from `dist/` and spoken to over
 *   stdio MCP, exactly as a client would. The eval never imports its tools;
 *   it only sees what `tools/list` and `tools/call` return.
 * - raw-sql: one read-only SQL tool defined here, guarded by the same
 *   `ReadOnlyDb` wrapper the server uses, so the baseline has the same access
 *   and the same safety, and nothing else.
 */
import path from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import pg from 'pg';

import { ReadOnlyDb } from '../src/db/readonly.js';

export type ConditionName = 'queue-doctor' | 'raw-sql';

export interface ToolCallResult {
  readonly text: string;
  readonly isError: boolean;
}

export interface Condition {
  readonly name: ConditionName;
  readonly tools: Anthropic.Tool[];
  /** Appended to the shared system prompt, the way an MCP client would. */
  readonly systemAddendum: string;
  call(name: string, input: unknown): Promise<ToolCallResult>;
  close(): Promise<void>;
}

/**
 * Both conditions get the same ceiling on how much one tool result can put in
 * context, so neither wins by being allowed a bigger read.
 */
export const MAX_TOOL_RESULT_CHARS = 40_000;

export function capResult(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n…[truncated by the eval harness: ${text.length - MAX_TOOL_RESULT_CHARS} more characters]`
  );
}

export async function queueDoctorCondition(
  repoRoot: string,
  databaseUrl: string,
): Promise<Condition> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.QUEUE_DOCTOR_DATABASE_URL = databaseUrl;
  env.QUEUE_DOCTOR_LOG_LEVEL = 'error';

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, 'dist', 'index.js')],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'queue-doctor-eval', version: '0.0.0' });
  await client.connect(transport);

  const listed = await client.listTools();
  const tools: Anthropic.Tool[] = listed.tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
  }));

  const instructions = client.getInstructions();
  const systemAddendum =
    instructions === undefined
      ? ''
      : `\n\n# MCP server instructions\n\n## queue-doctor\n${instructions}`;

  return {
    name: 'queue-doctor',
    tools,
    systemAddendum,
    async call(name, input) {
      try {
        const result = await client.callTool({
          name,
          arguments: (input ?? {}) as Record<string, unknown>,
        });
        const content = Array.isArray(result.content) ? result.content : [];
        const text = content
          .map((block: { type: string; text?: string }) =>
            block.type === 'text' ? (block.text ?? '') : `[${block.type} content]`,
          )
          .join('\n');
        return { text: capResult(text), isError: result.isError === true };
      } catch (err) {
        return { text: `MCP call failed: ${(err as Error).message}`, isError: true };
      }
    },
    async close() {
      await client.close();
    },
  };
}

const SQL_TOOL: Anthropic.Tool = {
  name: 'query',
  description:
    'Run one read-only SQL statement against the Postgres database that holds the job queue and ' +
    'return the rows as JSON. The statement runs inside a READ ONLY transaction with a 5 second ' +
    'statement timeout; at most 200 rows are returned, and `truncated` says whether there were more. ' +
    'Use information_schema or pg_catalog to explore the schema.',
  input_schema: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: 'A single SQL statement.' },
    },
    required: ['sql'],
  },
};

export function rawSqlCondition(databaseUrl: string): Condition {
  // Same connection options the server uses: read-only at the session level
  // as well as per transaction.
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    application_name: 'queue-doctor-eval-baseline',
    options: '-c default_transaction_read_only=on',
    max: 2,
  });
  const db = new ReadOnlyDb(pool, { statementTimeoutMs: 5_000, maxRows: 200 });

  return {
    name: 'raw-sql',
    tools: [SQL_TOOL],
    systemAddendum: '',
    async call(name, input) {
      if (name !== 'query') return { text: `Unknown tool: ${name}`, isError: true };
      const sql = (input as { sql?: unknown } | null)?.sql;
      if (typeof sql !== 'string' || sql.trim() === '') {
        return { text: 'Expected {"sql": "<statement>"}', isError: true };
      }
      try {
        const result = await db.query<Record<string, unknown>>(sql);
        const text = JSON.stringify({
          rowCount: result.rowCount,
          truncated: result.truncated,
          rows: result.rows,
        });
        return { text: capResult(text), isError: false };
      } catch (err) {
        return { text: `Query failed: ${(err as Error).message}`, isError: true };
      }
    },
    async close() {
      await db.close();
    },
  };
}
