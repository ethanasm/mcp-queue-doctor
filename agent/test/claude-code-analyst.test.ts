import { describe, expect, it } from 'vitest';

import { ClaudeCodeAnalyst, type ClaudeRunner } from '../src/claude-code-analyst.js';
import type { ServerLaunch } from '../src/mcp.js';
import type { Finding } from '../src/types.js';

const FINDING: Finding = {
  rule: 'stuck-jobs',
  severity: 'critical',
  title: 'demo/image-resize: 3 abandoned jobs',
  queue: 'demo/image-resize',
  explanation: '',
  evidence: {},
  recovery: [],
};

const READ_SERVER: ServerLaunch = { command: 'node', args: ['dist/index.js'], env: { QUEUE_DOCTOR_DATABASE_URL: 'postgres://x' } };
const SEEN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

const init = (servers = ['queue-doctor'], tools = ['mcp__queue-doctor__stuck_jobs', 'StructuredOutput']) =>
  JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: servers.map((name) => ({ name })), tools });

const STREAM = [
  init(),
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'mcp__queue-doctor__stuck_jobs', input: { olderThanMinutes: 60 } }] },
  }),
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: JSON.stringify({ jobs: [{ id: SEEN }] }) }] }] },
  }),
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    structured_output: {
      assessment: 'abandoned',
      humanSteps: ['restart the worker'],
      proposal: { action: 'cancel_job', queue: 'demo/image-resize', jobIds: [SEEN], rationale: 'r', risks: 'k' },
    },
  }),
];

function fake(lines: string[]) {
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const runner: ClaudeRunner = async function* (args, options) {
    calls.push({ args, env: options.env, cwd: options.cwd });
    await Promise.resolve();
    yield* lines;
  };
  return { runner, calls };
}

function analyst(runner: ClaudeRunner) {
  return new ClaudeCodeAnalyst({ bin: 'claude', model: 'opus', effort: 'medium', maxToolCalls: 5, readServer: READ_SERVER, runner });
}

describe('ClaudeCodeAnalyst', () => {
  it('maps the structured result, with tool calls and the ids seen in tool results', async () => {
    const { runner } = fake(STREAM);
    const analysis = await analyst(runner).analyse(FINDING);
    expect(analysis.proposal).toMatchObject({ action: 'cancel_job', queue: 'demo/image-resize', jobIds: [SEEN] });
    expect(analysis.toolCalls).toEqual([{ name: 'stuck_jobs', args: { olderThanMinutes: 60 } }]);
    expect(analysis.evidenceJobIds).toContain(SEEN);
  });

  it('locks the session down: one MCP server, no built-ins, no API key, no queue credentials', async () => {
    const { runner, calls } = fake(STREAM);
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    process.env.QUEUE_DOCTOR_WRITE_DATABASE_URL = 'postgres://w';
    try {
      await analyst(runner).analyse(FINDING);
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
      delete process.env.QUEUE_DOCTOR_WRITE_DATABASE_URL;
    }
    const [call] = calls;
    expect(call?.args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--setting-sources', 'project']));
    expect(call?.args[call.args.indexOf('--tools') + 1]).toBe('');
    expect(call?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call?.env.QUEUE_DOCTOR_WRITE_DATABASE_URL).toBeUndefined();
    expect(call?.cwd).toMatch(/triage-claude-code-/);
  });

  it('refuses a server launch that could register write tools', () => {
    const make = (readServer: typeof READ_SERVER) =>
      new ClaudeCodeAnalyst({ bin: 'claude', model: 'o', effort: 'low', maxToolCalls: 5, readServer, runner: fake([]).runner });
    expect(() => make({ ...READ_SERVER, args: ['dist/index.js', '--allow-writes'] })).toThrow(/read-only/);
    expect(() => make({ ...READ_SERVER, env: { QUEUE_DOCTOR_WRITE_DATABASE_URL: 'postgres://w' } })).toThrow(
      /must not set/,
    );
  });

  it('stops if the session comes up with anything beyond the read-only queue doctor', async () => {
    await expect(analyst(fake([init(['queue-doctor', 'claude.ai Gmail'])]).runner).analyse(FINDING)).rejects.toThrow(
      /unexpected MCP servers: claude.ai Gmail/,
    );
    await expect(analyst(fake([init(undefined, ['Bash', 'StructuredOutput'])]).runner).analyse(FINDING)).rejects.toThrow(
      /unexpected tools: Bash/,
    );
    await expect(
      analyst(fake([init(undefined, ['mcp__queue-doctor__retry_job'])]).runner).analyse(FINDING),
    ).rejects.toThrow(/write tools/);
  });

  it('reports a failed or missing result as an error', async () => {
    await expect(analyst(fake([init()]).runner).analyse(FINDING)).rejects.toThrow(/without a result/);
    const failed = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'stopped' });
    await expect(analyst(fake([init(), failed]).runner).analyse(FINDING)).rejects.toThrow(/error_max_turns/);
  });

  it('keeps the result message when the CLI then exits non-zero', async () => {
    // The CLI prints its error result, then exits 1 with nothing on stderr.
    // The exit used to replace the result, leaving only "exited with 1".
    const failed = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'API Error: 529 overloaded',
    });
    const runner: ClaudeRunner = async function* () {
      await Promise.resolve();
      yield init();
      yield failed;
      throw new Error('claude exited with 1: no stderr');
    };
    await expect(analyst(runner).analyse(FINDING)).rejects.toThrow(
      'Claude Code analysis failed (error_during_execution): API Error: 529 overloaded (claude exited with 1: no stderr)',
    );
  });
});
