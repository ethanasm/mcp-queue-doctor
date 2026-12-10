import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { ANALYSIS_SCHEMA, AnalysisOutput, SYSTEM_PROMPT, extractJobIds, findingPrompt, toAnalysis } from './analyst.js';
import type { ServerLaunch } from './mcp.js';
import type { Analysis, Analyst, Finding } from './types.js';

/** The MCP server name the analysis session sees; tools arrive as mcp__queue-doctor__<tool>. */
export const MCP_NAME = 'queue-doctor';
const TOOL_PREFIX = `mcp__${MCP_NAME}__`;
/** Built-ins that stay even with --tools "": the structured answer itself, and reading MCP resources. */
const ALLOWED_BUILTINS = new Set(['StructuredOutput', 'ListMcpResourcesTool', 'ReadMcpResourceTool']);

/** Runs `claude` with the given args and yields its stdout line by line. Injectable for tests. */
export type ClaudeRunner = (
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number },
) => AsyncIterable<string>;

export interface ClaudeCodeAnalystOptions {
  /** Path or name of the Claude Code CLI. */
  readonly bin: string;
  readonly model: string;
  readonly effort: string;
  /** Most tool calls one analysis may make before it is stopped. */
  readonly maxToolCalls: number;
  /**
   * How to launch mcp-queue-doctor for the analysis session. This must be a
   * read-only launch: no --allow-writes and no write connection, so the model's
   * own server has no write tools at all.
   */
  readonly readServer: ServerLaunch;
  readonly timeoutMs?: number;
  readonly runner?: ClaudeRunner;
}

interface StreamMessage {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  mcp_servers?: { name: string; status?: string }[];
  tools?: string[];
  message?: { content?: unknown };
}

interface Block {
  type?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
}

function blocks(message: StreamMessage): Block[] {
  const content = message.message?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
}

/** Refuse a server launch that could register write tools. */
export function assertReadOnlyLaunch(launch: ServerLaunch): void {
  if (launch.args.includes('--allow-writes')) {
    throw new Error('The analysis session must get a read-only server launch, not one with --allow-writes.');
  }
  for (const key of ['QUEUE_DOCTOR_WRITE_DATABASE_URL', 'QUEUE_DOCTOR_ALLOW_WRITES']) {
    if (launch.env[key] !== undefined) {
      throw new Error(`The analysis session's server environment must not set ${key}.`);
    }
  }
}

const spawnRunner: ClaudeRunner = async function* (args, { env, cwd, timeoutMs }) {
  const child = spawn(args[0]!, args.slice(1), { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const exited = new Promise<number | null>((done) => child.on('close', done));
  const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
  try {
    for await (const line of createInterface({ input: child.stdout })) yield line;
    const code = await exited;
    if (code !== 0) throw new Error(`claude exited with ${code}: ${stderr.trim() || 'no stderr'}`);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGTERM');
  }
};

/**
 * The analysis, run by Claude Code in headless mode instead of the Messages
 * API: it uses whatever Claude Code is signed in with. The session is locked
 * down to one thing, reading the queue:
 *
 * - its only MCP server is a read-only launch of mcp-queue-doctor
 *   (--strict-mcp-config, so no user or claude.ai connectors load);
 * - every built-in tool (Bash, Edit, Read, WebFetch, ...) is disabled;
 * - it runs in an empty temporary directory with project settings only, so no
 *   CLAUDE.md, user hooks or memory leak in;
 * - ANTHROPIC_API_KEY is removed from its environment, so it authenticates the
 *   way an interactive Claude Code does.
 *
 * Evidence ids are taken from the tool results in the stream, so the same
 * "every id must have been seen" check applies as with the API analyst.
 */
export class ClaudeCodeAnalyst implements Analyst {
  readonly #options: ClaudeCodeAnalystOptions;

  constructor(options: ClaudeCodeAnalystOptions) {
    assertReadOnlyLaunch(options.readServer);
    this.#options = options;
  }

  args(mcpConfigPath: string): string[] {
    const o = this.#options;
    return [
      o.bin,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--model',
      o.model,
      '--effort',
      o.effort,
      '--system-prompt',
      SYSTEM_PROMPT,
      '--json-schema',
      JSON.stringify(ANALYSIS_SCHEMA),
      '--mcp-config',
      mcpConfigPath,
      '--strict-mcp-config',
      '--tools',
      '',
      '--allowedTools',
      `mcp__${MCP_NAME}`,
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--setting-sources',
      'project',
    ];
  }

  async analyse(finding: Finding): Promise<Analysis> {
    const o = this.#options;
    const dir = mkdtempSync(join(tmpdir(), 'triage-claude-code-'));
    try {
      const configPath = join(dir, 'mcp.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: {
            [MCP_NAME]: { command: o.readServer.command, args: o.readServer.args, env: o.readServer.env },
          },
        }),
        { mode: 0o600 },
      );
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env['ANTHROPIC_API_KEY'];
      for (const key of Object.keys(env)) if (key.startsWith('QUEUE_DOCTOR_')) delete env[key];

      const args = [...this.args(configPath), findingPrompt(finding)];
      const lines = (o.runner ?? spawnRunner)(args, { env, cwd: dir, timeoutMs: o.timeoutMs ?? 600_000 });
      return await this.#consume(lines, finding);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async #consume(lines: AsyncIterable<string>, finding: Finding): Promise<Analysis> {
    const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
    const evidence = new Set<string>(extractJobIds(JSON.stringify(finding)));
    let result: StreamMessage | undefined;

    try {
      await this.#read(lines, toolCalls, evidence, (message) => (result = message));
    } catch (err) {
      // A non-zero exit arrives after the stream ends, so the result message,
      // which says why the run failed, has already been read. Keep it.
      if (result !== undefined && (result.is_error === true || result.subtype !== 'success')) {
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(`${failureText(result)} (${why})`, { cause: err });
      }
      throw err;
    }

    if (result === undefined) throw new Error('Claude Code ended without a result.');
    if (result.is_error === true || result.subtype !== 'success') throw new Error(failureText(result));
    const structured: unknown = result.structured_output ?? JSON.parse(result.result ?? 'null');
    return toAnalysis(AnalysisOutput.parse(structured), toolCalls, evidence);
  }

  async #read(
    lines: AsyncIterable<string>,
    toolCalls: { name: string; args: Record<string, unknown> }[],
    evidence: Set<string>,
    onResult: (message: StreamMessage) => void,
  ): Promise<void> {
    for await (const line of lines) {
      if (line.trim() === '') continue;
      let message: StreamMessage;
      try {
        message = JSON.parse(line) as StreamMessage;
      } catch {
        continue;
      }

      if (message.type === 'system' && message.subtype === 'init') {
        // Belt and braces on the lockdown: refuse to continue if the session
        // came up with any server or tool beyond the read-only queue doctor.
        const servers = (message.mcp_servers ?? []).map((server) => server.name);
        const extra = servers.filter((name) => name !== MCP_NAME);
        if (extra.length > 0) throw new Error(`Analysis session loaded unexpected MCP servers: ${extra.join(', ')}`);
        const tools = (message.tools ?? []).filter((t) => !t.startsWith(TOOL_PREFIX) && !ALLOWED_BUILTINS.has(t));
        if (tools.length > 0) throw new Error(`Analysis session has unexpected tools: ${tools.join(', ')}`);
        const writeTools = (message.tools ?? []).filter((t) => /(retry_job|cancel_job|pause_queue)$/.test(t));
        if (writeTools.length > 0) throw new Error(`Analysis session can see write tools: ${writeTools.join(', ')}`);
      }

      if (message.type === 'assistant') {
        for (const block of blocks(message)) {
          if (block.type === 'tool_use' && block.name?.startsWith(TOOL_PREFIX)) {
            toolCalls.push({
              name: block.name.slice(TOOL_PREFIX.length),
              args: (block.input ?? {}) as Record<string, unknown>,
            });
            if (toolCalls.length > this.#options.maxToolCalls) {
              throw new Error(`The analyst made more than ${this.#options.maxToolCalls} tool calls.`);
            }
          }
        }
      }

      if (message.type === 'user') {
        for (const block of blocks(message)) {
          if (block.type === 'tool_result') for (const id of extractJobIds(textOf(block.content))) evidence.add(id);
        }
      }

      if (message.type === 'result') onResult(message);
    }
  }
}

function failureText(result: StreamMessage): string {
  return `Claude Code analysis failed (${result.subtype ?? 'error'}): ${result.result ?? ''}`.trim();
}
