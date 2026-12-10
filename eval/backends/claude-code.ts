/**
 * Backend 2: Claude Code in headless mode (`claude -p`), on whatever login the
 * CLI has, typically a Claude subscription. Claude Code owns the agent loop;
 * the eval hands it one condition's MCP server and nothing else.
 *
 * Isolation, because the comparison means nothing if either agent can reach
 * around its condition:
 * - `--tools ""`: no built-in tools at all (no Bash, file reads, web).
 * - `--strict-mcp-config` + `--mcp-config`: only this condition's server;
 *   the user's and the project's MCP servers are ignored.
 * - `--setting-sources ""`: no user, project or local settings, so no hooks
 *   or permission rules from the machine running the eval.
 * - `--system-prompt`: the shared prompt replaces Claude Code's default.
 * - An empty temporary working folder, so no CLAUDE.md is discovered.
 * - ANTHROPIC_API_KEY is removed from the child's environment, so the CLI
 *   uses its own login rather than a key.
 * Every run's init message is checked: if the agent can see any tool outside
 * its condition's server, the run is rejected.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  EFFORT,
  MODEL,
  QUESTION,
  SYSTEM_PROMPT,
  type AgentRun,
  type Backend,
  type ToolCallRecord,
} from '../agent.js';
import type { ServerSpec } from '../conditions.js';
import { judgeSystemPrompt, judgeUserMessage, parseVerdict, VERDICT_SCHEMA } from '../judge.js';
import { emptyUsage, type Usage } from '../usage.js';

const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const BLOCKED_TOOLS = 'Bash,Read,Write,Edit,Glob,Grep,WebFetch,WebSearch,Task,Agent,Skill,NotebookEdit';

export function claudeBin(): string {
  return process.env.CLAUDE_BIN ?? 'claude';
}

interface ModelUsageEntry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface ResultMessage {
  type: 'result';
  subtype: string;
  is_error: boolean;
  num_turns: number;
  result?: string;
  terminal_reason?: string;
  structured_output?: unknown;
  modelUsage?: Record<string, ModelUsageEntry>;
}

/**
 * What a saved transcript keeps. Claude Code's stream also carries local paths,
 * the installed plugin list and the account's rate-limit state, none of which
 * belongs in results that may be committed to a public repository.
 */
const KEPT_INIT_FIELDS = ['type', 'subtype', 'model', 'tools', 'mcp_servers', 'claude_code_version'];
const KEPT_RESULT_FIELDS = [
  'type',
  'subtype',
  'is_error',
  'num_turns',
  'result',
  'stop_reason',
  'terminal_reason',
  'duration_ms',
  'usage',
  'modelUsage',
  'permission_denials',
];

export function redactStreamMessage(message: Record<string, unknown>): Record<string, unknown> | null {
  const pick = (fields: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(fields.filter((f) => f in message).map((f) => [f, message[f]]));
  if (message.type === 'system' && message.subtype === 'init') return pick(KEPT_INIT_FIELDS);
  if (message.type === 'result') return pick(KEPT_RESULT_FIELDS);
  if (message.type === 'assistant' || message.type === 'user') return pick(['type', 'message']);
  return null;
}

function toUsage(entry: ModelUsageEntry, turns: number): Usage {
  return {
    turns,
    inputTokens: entry.inputTokens ?? 0,
    outputTokens: entry.outputTokens ?? 0,
    cacheReadTokens: entry.cacheReadInputTokens ?? 0,
    cacheWriteTokens: entry.cacheCreationInputTokens ?? 0,
  };
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return env;
}

/** Run `claude -p`, feeding the prompt on stdin, and return stdout. */
function runClaude(args: readonly string[], prompt: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(claudeBin(), args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`claude -p timed out after ${RUN_TIMEOUT_MS / 60000} minutes`));
    }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // A failed run still prints its result message; let the caller read it.
      if (code !== 0 && stdout.trim() === '') {
        reject(new Error(`claude -p exited ${code}: ${stderr.slice(0, 2000)}`));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.end(prompt);
  });
}

function baseArgs(systemPrompt: string): string[] {
  return [
    '-p',
    '--model',
    MODEL,
    '--effort',
    EFFORT,
    '--system-prompt',
    systemPrompt,
    '--tools',
    '',
    '--disallowedTools',
    BLOCKED_TOOLS,
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
  ];
}

function withScratchDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'queue-doctor-eval-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

export function claudeCodeBackend(): Backend {
  return {
    name: 'claude-code',
    reportsCost: false,

    runAgent(condition, spec: ServerSpec, trial) {
      return withScratchDir(async (dir): Promise<AgentRun> => {
        const startedAt = Date.now();
        const configPath = path.join(dir, 'mcp.json');
        writeFileSync(
          configPath,
          JSON.stringify({
            mcpServers: {
              [spec.name]: { command: spec.command, args: spec.args, env: spec.env },
            },
          }),
        );
        const prefix = `mcp__${spec.name}__`;
        const stdout = await runClaude(
          [
            ...baseArgs(SYSTEM_PROMPT),
            '--mcp-config',
            configPath,
            '--allowedTools',
            `mcp__${spec.name}`,
            '--output-format',
            'stream-json',
            '--verbose',
          ],
          QUESTION,
          dir,
        );

        const transcript: unknown[] = [];
        const toolCalls: ToolCallRecord[] = [];
        const pending = new Map<string, { name: string; input: unknown }>();
        let result: ResultMessage | undefined;

        for (const line of stdout.split('\n')) {
          if (line.trim() === '') continue;
          const message = JSON.parse(line) as {
            type: string;
            subtype?: string;
            tools?: string[];
            mcp_servers?: { name: string; status: string }[];
            message?: { content?: { type: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean }[] };
          };
          const kept = redactStreamMessage(message);
          if (kept !== null) transcript.push(kept);

          if (message.type === 'system' && message.subtype === 'init') {
            const tools = message.tools ?? [];
            const foreign = tools.filter((tool) => !tool.startsWith(prefix));
            if (foreign.length > 0 || tools.length === 0) {
              throw new Error(
                `isolation check failed for ${condition}: tools visible = ${JSON.stringify(tools)}`,
              );
            }
            const server = message.mcp_servers?.find((s) => s.name === spec.name);
            if (server?.status !== 'connected') {
              throw new Error(`MCP server ${spec.name} did not connect: ${JSON.stringify(message.mcp_servers)}`);
            }
          }
          for (const block of message.message?.content ?? []) {
            if (message.type === 'assistant' && block.type === 'tool_use' && block.id !== undefined) {
              pending.set(block.id, { name: (block.name ?? '').replace(prefix, ''), input: block.input });
            }
            if (message.type === 'user' && block.type === 'tool_result' && block.tool_use_id !== undefined) {
              const call = pending.get(block.tool_use_id);
              if (call !== undefined) toolCalls.push({ ...call, isError: block.is_error === true });
            }
          }
          if (message.type === 'result') result = message as unknown as ResultMessage;
        }

        if (result === undefined) throw new Error(`no result message from claude -p (${condition})`);
        if (result.is_error) {
          throw new Error(`claude -p failed (${condition}): ${result.subtype} ${result.result ?? ''}`);
        }

        const sideUsage: Record<string, Usage> = {};
        for (const [model, entry] of Object.entries(result.modelUsage ?? {})) {
          if (model !== MODEL) sideUsage[model] = toUsage(entry, 0);
        }
        const own = result.modelUsage?.[MODEL];

        return {
          condition,
          trial,
          backend: 'claude-code',
          answer: (result.result ?? '').trim(),
          stopReason: result.terminal_reason ?? result.subtype,
          hitTurnCap: false,
          toolCalls,
          usage: own === undefined ? emptyUsage() : toUsage(own, result.num_turns),
          sideUsage,
          elapsedMs: Date.now() - startedAt,
          transcript,
        };
      });
    },

    judge(answer) {
      return withScratchDir(async (dir) => {
        const stdout = await runClaude(
          [
            ...baseArgs(judgeSystemPrompt()),
            '--json-schema',
            JSON.stringify(VERDICT_SCHEMA),
            '--output-format',
            'json',
          ],
          judgeUserMessage(answer),
          dir,
        );
        const result = JSON.parse(stdout) as ResultMessage;
        if (result.is_error) throw new Error(`judge failed: ${result.subtype} ${result.result ?? ''}`);
        const own = result.modelUsage?.[MODEL];
        return {
          verdict: parseVerdict(result.structured_output),
          usage: own === undefined ? emptyUsage() : toUsage(own, result.num_turns),
        };
      });
    },
  };
}
