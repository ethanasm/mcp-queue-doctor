import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import type { Finding, QueueTools, ReadTool, WriteResponse, WriteToolName } from './types.js';

/** Tools that change a queue. The analyst never sees these, whatever the server's annotations say. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(['retry_job', 'cancel_job', 'pause_queue']);

export interface ServerLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

function parse(result: unknown): WriteResponse {
  const text = textOf(result);
  try {
    return JSON.parse(text) as WriteResponse;
  } catch {
    return { status: 'unparseable', message: text };
  }
}

/**
 * mcp-queue-doctor, spawned over stdio, as the agent's queue client.
 *
 * Deliberately does not declare the MCP elicitation capability, in either
 * protocol era. The agent's human approval is durable (it can arrive hours
 * later, from another process), and neither a 2025 elicitation request nor a
 * 2026-07-28 input_required round is meant to outlive the call that raised
 * it. So the server falls back to its preview-token protocol, and the token
 * is held by the graph's code, never by the model.
 */
export class McpQueueTools implements QueueTools {
  readonly #client: Client;
  #readTools: ReadTool[] | null = null;

  private constructor(client: Client) {
    this.#client = client;
  }

  /** Wrap an already-connected client. Used by tests over an in-memory transport. */
  static fromClient(client: Client): McpQueueTools {
    return new McpQueueTools(client);
  }

  static async connect(launch: ServerLaunch): Promise<McpQueueTools> {
    const transport = new StdioClientTransport({
      command: launch.command,
      args: [...launch.args],
      env: launch.env,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'queue-triage-agent', version: '0.0.0' }, { capabilities: {} });
    await client.connect(transport);
    return new McpQueueTools(client);
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async diagnose(): Promise<{ findings: Finding[]; [key: string]: unknown }> {
    const result = await this.#client.callTool({ name: 'diagnose', arguments: { includeInfo: false } });
    if ((result as { isError?: boolean }).isError === true) {
      throw new Error(`diagnose failed: ${textOf(result)}`);
    }
    const parsed = JSON.parse(textOf(result)) as { findings?: Finding[]; [key: string]: unknown };
    return { ...parsed, findings: parsed.findings ?? [] };
  }

  async readTools(): Promise<ReadTool[]> {
    if (this.#readTools !== null) return this.#readTools;
    const { tools } = await this.#client.listTools();
    // Two independent filters: the server must annotate the tool read-only,
    // and its name must not be a known write tool.
    this.#readTools = tools
      .filter((tool) => tool.annotations?.readOnlyHint === true && !WRITE_TOOLS.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema,
      }));
    return this.#readTools;
  }

  async callRead(name: string, args: Record<string, unknown>): Promise<string> {
    const allowed = await this.readTools();
    if (!allowed.some((tool) => tool.name === name)) {
      throw new Error(`Refusing to call ${name}: not a read-only tool`);
    }
    return textOf(await this.#client.callTool({ name, arguments: args }));
  }

  async #hasTool(name: string): Promise<boolean> {
    const { tools } = await this.#client.listTools();
    return tools.some((tool) => tool.name === name);
  }

  async preview(tool: WriteToolName, queue: string, jobIds: readonly string[]): Promise<WriteResponse> {
    if (!(await this.#hasTool(tool))) {
      return {
        status: 'writes_disabled',
        message:
          'The server was started without write access, so this proposal cannot be previewed or executed. ' +
          'Set QUEUE_DOCTOR_WRITE_DATABASE_URL for the agent to enable it.',
      };
    }
    return parse(await this.#client.callTool({ name: tool, arguments: { queue, jobIds: [...jobIds] } }));
  }

  async confirm(
    tool: WriteToolName,
    queue: string,
    jobIds: readonly string[],
    token: string,
  ): Promise<WriteResponse> {
    return parse(
      await this.#client.callTool({
        name: tool,
        arguments: { queue, jobIds: [...jobIds], confirmationToken: token },
      }),
    );
  }
}
