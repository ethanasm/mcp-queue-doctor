/**
 * The whole loop against the real thing: the built MCP server (with writes
 * enabled), a real pg-boss database seeded by the demo's chaos script, the
 * LangGraph agent with its SQLite checkpointer. Only the model is replaced, by
 * a scripted analyst that reads evidence through the same read-only tools the
 * model would get, so this proves the plumbing (nothing is written before
 * approval, a rejection writes nothing, an approval writes exactly the
 * previewed rows) without spending tokens or depending on model judgement.
 *
 * Opt-in: set TRIAGE_E2E_DATABASE_URL to a throwaway local database, build the
 * server (`npm run build` at the repo root) and install examples/demo. The URL
 * must point at loopback; anything else is refused before a connection opens.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadAgentConfig } from '../src/config.js';
import { McpQueueTools } from '../src/mcp.js';
import { TriageAgent } from '../src/triage.js';
import type { Analysis, Analyst, Finding, Proposal, QueueTools } from '../src/types.js';

const URL = process.env.TRIAGE_E2E_DATABASE_URL;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEMO = join(ROOT, 'examples/demo');

function assertLoopback(url: string): void {
  const host = new globalThis.URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error(`Refusing to run write e2e against non-loopback host ${host}`);
  }
}

interface JobRow {
  id: string;
  name: string;
  state: string;
  row: string;
}

/** Every job row in full, so "nothing else changed" is checked column by column. */
async function snapshot(client: pg.Client): Promise<Map<string, JobRow>> {
  const { rows } = await client.query<JobRow>(
    `select id::text, name, state::text, to_jsonb(j)::text as row from pgboss.job j order by id`,
  );
  return new Map(rows.map((r) => [r.id, r]));
}

function changedIds(before: Map<string, JobRow>, after: Map<string, JobRow>): string[] {
  const ids = new Set([...before.keys(), ...after.keys()]);
  return [...ids].filter((id) => before.get(id)?.row !== after.get(id)?.row).sort();
}

/**
 * Stands in for Claude. Its policy is the one the system prompt asks for:
 * leave the retry storm alone, release the abandoned jobs, and retry the
 * expiry-overrun failures (as if the timeout fix had shipped). Ids come only
 * from tool output, exactly as the real analyst's must.
 */
class ScriptedAnalyst implements Analyst {
  async analyse(finding: Finding, tools: QueueTools): Promise<Analysis> {
    const none = (rationale: string): Analysis => ({
      assessment: rationale,
      humanSteps: ['see finding'],
      proposal: { action: 'none', queue: null, jobIds: [], rationale, risks: '' },
      toolCalls: [],
      evidenceJobIds: [],
    });
    const grounded = async (tool: string, args: Record<string, unknown>, action: Proposal['action']) => {
      const text = await tools.callRead(tool, args);
      const { jobs } = JSON.parse(text) as { jobs: { id: string; queue: string }[] };
      const ids = jobs.filter((job) => job.queue === finding.queue).map((job) => job.id);
      return {
        assessment: `scripted ${finding.rule}`,
        humanSteps: ['see finding'],
        proposal: { action, queue: finding.queue, jobIds: ids, rationale: 'scripted', risks: 'scripted' },
        toolCalls: [{ name: tool, args }],
        evidenceJobIds: ids,
      } satisfies Analysis;
    };

    switch (finding.rule) {
      case 'stuck-jobs':
        return grounded('stuck_jobs', { olderThanMinutes: 60 }, 'cancel_job');
      case 'expiry-overrun':
        return grounded('failed_jobs', { queue: finding.queue, windowHours: 24, groupByError: false }, 'retry_job');
      default:
        return none('No write helps here.');
    }
  }
}

describe.skipIf(URL === undefined)('demo end to end (scripted analyst, real server and database)', () => {
  let client: pg.Client;
  let queue: McpQueueTools;
  let triage: TriageAgent;

  beforeAll(async () => {
    assertLoopback(URL!);
    if (!existsSync(join(ROOT, 'dist/index.js'))) throw new Error('Build the server first: npm run build');
    execFileSync(process.execPath, ['chaos.mjs'], {
      cwd: DEMO,
      env: { ...process.env, DEMO_DATABASE_URL: URL },
      stdio: 'ignore',
    });

    const config = loadAgentConfig({
      PATH: process.env.PATH,
      QUEUE_DOCTOR_DATABASE_URL: URL,
      QUEUE_DOCTOR_WRITE_DATABASE_URL: URL,
    });
    expect(config.writesEnabled).toBe(true);
    queue = await McpQueueTools.connect(config.server);
    const stateDir = mkdtempSync(join(tmpdir(), 'triage-e2e-'));
    triage = new TriageAgent({
      queue,
      analyst: new ScriptedAnalyst(),
      checkpointer: SqliteSaver.fromConnString(join(stateDir, 'checkpoints.sqlite')),
      stateDir,
      minSeverity: 'warning',
      cooldownHours: 6,
    });
    client = new pg.Client({ connectionString: URL });
    await client.connect();
  }, 60_000);

  afterAll(async () => {
    await queue?.close();
    await client?.end();
  });

  it('triages the planted incidents, writes only what a human approved', async () => {
    const before = await snapshot(client);
    const views = await triage.poll();
    const byRule = new Map(views.map((view) => [view.record.rule, view]));

    // Every warning-or-worse planted scenario became an incident.
    expect([...byRule.keys()].sort()).toEqual(
      ['duplicate-registration', 'expiry-overrun', 'missed-schedule', 'retry-storm', 'stuck-jobs'].sort(),
    );
    // The retry storm gets advice, not a write.
    expect(byRule.get('retry-storm')?.record.status).toBe('no_action');
    expect(byRule.get('retry-storm')?.approval).toBeNull();

    const stuck = byRule.get('stuck-jobs')!;
    const overrun = byRule.get('expiry-overrun')!;
    expect(stuck.approval?.serverPreview).toMatch(/^Cancel 3 jobs in queue 'demo\/image-resize'/);
    expect(overrun.approval?.proposal.jobIds).toHaveLength(9);

    // Polling, analysing and previewing wrote nothing.
    expect(changedIds(before, await snapshot(client))).toEqual([]);

    // A rejection writes nothing.
    const rejected = await triage.decide(overrun.record.id, { decision: 'reject', by: 'e2e', note: 'fix timeout first' });
    expect(rejected.record.status).toBe('declined');
    expect(changedIds(before, await snapshot(client))).toEqual([]);

    // An approval writes exactly the previewed rows, and only as described.
    const approved = await triage.decide(stuck.record.id, { decision: 'approve', by: 'e2e' });
    expect(approved.record.status).toBe('executed');
    const after = await snapshot(client);
    const changed = changedIds(before, after);
    expect(changed).toEqual([...stuck.approval!.proposal.jobIds].sort());
    for (const id of changed) {
      expect(before.get(id)).toMatchObject({ name: 'demo/image-resize', state: 'active' });
      expect(after.get(id)).toMatchObject({ name: 'demo/image-resize', state: 'cancelled' });
    }

    // Nothing is left waiting, and a second poll does not re-raise the same problems.
    expect(await triage.pending()).toEqual([]);
    expect(await triage.poll()).toEqual([]);
  }, 120_000);
});
