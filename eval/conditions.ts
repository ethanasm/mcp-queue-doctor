/**
 * The two things an agent can be handed, each as a stdio MCP server:
 *
 * - queue-doctor: the real server, spawned from `dist/`. The eval never
 *   imports its tools; it only sees what `tools/list` and `tools/call` return.
 * - raw-sql: `eval/sql-server.ts`, one read-only `query` tool.
 *
 * Both backends start the same server specs, so the conditions are defined
 * once: the API backend connects to them with an MCP client of its own, and
 * the Claude Code backend hands them to `claude -p --mcp-config`.
 */
import path from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const CONDITION_NAMES = ['queue-doctor', 'raw-sql'] as const;
export type ConditionName = (typeof CONDITION_NAMES)[number];

export interface ServerSpec {
  /** MCP server name; Claude Code prefixes tools with `mcp__<name>__`. */
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export function serverSpec(condition: ConditionName, repoRoot: string, databaseUrl: string): ServerSpec {
  if (condition === 'queue-doctor') {
    return {
      name: 'queue-doctor',
      command: process.execPath,
      args: [path.join(repoRoot, 'dist', 'index.js')],
      env: { QUEUE_DOCTOR_DATABASE_URL: databaseUrl, QUEUE_DOCTOR_LOG_LEVEL: 'error' },
    };
  }
  return {
    // A neutral name: the baseline should not be told what it is the baseline for.
    name: 'postgres',
    command: path.join(repoRoot, 'node_modules', '.bin', 'tsx'),
    args: [path.join(repoRoot, 'eval', 'sql-server.ts')],
    env: { EVAL_SQL_DATABASE_URL: databaseUrl },
  };
}

/**
 * The API backend's ceiling on how much one tool result can put in context,
 * applied to both conditions so neither wins by being allowed a bigger read.
 * Under Claude Code, its own MCP output limit applies instead.
 */
export const MAX_TOOL_RESULT_CHARS = 40_000;

export function capResult(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_TOOL_RESULT_CHARS) +
    `\n…[truncated by the eval harness: ${text.length - MAX_TOOL_RESULT_CHARS} more characters]`
  );
}

export interface ToolCallResult {
  readonly text: string;
  readonly isError: boolean;
}

/** A condition connected over MCP, for the API backend. */
export interface ConnectedCondition {
  readonly name: ConditionName;
  readonly tools: Anthropic.Tool[];
  /** Appended to the system prompt, the way an MCP client such as Claude Code does. */
  readonly systemAddendum: string;
  call(name: string, input: unknown): Promise<ToolCallResult>;
  close(): Promise<void>;
}

export async function connectCondition(
  name: ConditionName,
  spec: ServerSpec,
): Promise<ConnectedCondition> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, spec.env);

  const transport = new StdioClientTransport({
    command: spec.command,
    args: [...spec.args],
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
    instructions === undefined || instructions === ''
      ? ''
      : `\n\n# MCP server instructions\n\n## ${spec.name}\n${instructions}`;

  return {
    name,
    tools,
    systemAddendum,
    async call(tool, input) {
      try {
        const result = await client.callTool({
          name: tool,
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
