import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  callTool,
  clientTasksExtension,
  isTaskHandle,
  isWireCallToolResult,
  pollUntilSettled,
  type Era,
  type ToolCallAnswer,
} from '../support/mcp.js';

/**
 * The shipped entry point, over real stdio, against the demo's planted
 * incidents, once per kind of client the server now has to serve:
 *
 * - a 2025-era client (`initialize` handshake): what Claude Code and Codex
 *   speak today, so the one that must not regress;
 * - a 2026-07-28 client that has not opted into Tasks: synchronous answer;
 * - a 2026-07-28 client that has: a task handle, then the same diagnosis
 *   through `tasks/get`.
 *
 * Each must see all seven rule types. Opt-in, because it needs the demo
 * database with the chaos script already run against it:
 *
 *   cd examples/demo && docker compose up -d && npm run chaos
 *   QUEUE_DOCTOR_DEMO_DATABASE_URL=postgres://demo:demo@127.0.0.1:55432/demo npm run test:integration
 *
 * It builds first, so it can never pass against a stale `dist/`.
 */
const DEMO_URL = process.env['QUEUE_DOCTOR_DEMO_DATABASE_URL'];
const describeIfDemo = DEMO_URL === undefined ? describe.skip : describe;

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const PLANTED_RULES = [
  'dead-queue',
  'duplicate-registration',
  'expiry-overrun',
  'missed-schedule',
  'retention-window',
  'retry-storm',
  'stuck-jobs',
];

function ruleTypes(result: Record<string, unknown>): string[] {
  const content = result['content'] as { type: string; text: string }[];
  const body = JSON.parse(content[0]!.text) as { findings: { rule: string }[] };
  return [...new Set(body.findings.map((finding) => finding.rule))].sort();
}

describeIfDemo('MCP end to end over stdio against the demo database', () => {
  let client: Client | undefined;

  beforeAll(() => {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore' });
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  async function open(era: Era, tasks: boolean): Promise<Client> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['dist/index.js'],
      cwd: ROOT,
      env: {
        PATH: process.env['PATH'] ?? '',
        QUEUE_DOCTOR_DATABASE_URL: DEMO_URL!,
        QUEUE_DOCTOR_LOG_LEVEL: 'warn',
      },
      stderr: 'ignore',
    });
    client = new Client(
      { name: 'queue-doctor-e2e', version: '0.0.0' },
      {
        ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
        extensions: tasks ? [clientTasksExtension] : [],
      },
    );
    await client.connect(transport);
    return client;
  }

  it('lists all eight tools to a 2025-era client', async () => {
    const c = await open('legacy', false);
    const { tools } = await c.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'diagnose',
      'failed_jobs',
      'job_detail',
      'missed_schedules',
      'queue_overview',
      'schedule_status',
      'server_info',
      'stuck_jobs',
    ]);
  });

  it.each<[string, Era, boolean]>([
    ['a 2025-era client (initialize), synchronously', 'legacy', false],
    ['a 2026-07-28 client without Tasks, synchronously', 'modern', false],
  ])('diagnose returns all seven rule types to %s', async (_label, era, tasks) => {
    const c = await open(era, tasks);
    const answer: ToolCallAnswer = await callTool(c, 'diagnose');
    expect(isTaskHandle(answer)).toBe(false);
    expect(ruleTypes(answer)).toEqual(PLANTED_RULES);
  });

  it('diagnose runs as a Task for a 2026-07-28 client that opts in, and the task result has all seven rule types', async () => {
    const c = await open('modern', true);
    expect(c.getServerCapabilities()?.extensions).toHaveProperty(['io.modelcontextprotocol/tasks']);

    const handle = await callTool(c, 'diagnose');
    expect(isTaskHandle(handle)).toBe(true);
    if (!isTaskHandle(handle)) return;

    const settled = await pollUntilSettled(c, handle.taskId, { intervalMs: handle.pollIntervalMs ?? 100 });
    expect(settled.status).toBe('completed');
    if (settled.status !== 'completed') return;
    expect(isWireCallToolResult(settled.result)).toBe(true);
    expect(ruleTypes(settled.result)).toEqual(PLANTED_RULES);
  });
});
