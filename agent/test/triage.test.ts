import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemorySaver, type BaseCheckpointSaver } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { extractJobIds } from '../src/analyst.js';
import { validateProposal } from '../src/graph.js';
import { McpQueueTools } from '../src/mcp.js';
import { TriageAgent } from '../src/triage.js';
import type {
  Analysis,
  Analyst,
  Finding,
  Proposal,
  QueueTools,
  ReadTool,
  WriteResponse,
  WriteToolName,
} from '../src/types.js';

const STORM: Finding = {
  rule: 'retry-storm',
  severity: 'critical',
  title: 'demo/corpus-fill: 140 failures in 3m',
  queue: 'demo/corpus-fill',
  explanation: 'A rate-limited upstream.',
  evidence: {},
  recovery: [{ action: 'Do NOT bulk-retry these jobs yet.', safety: 'dangerous' }],
};

const OVERRUN: Finding = {
  rule: 'stuck-jobs',
  severity: 'critical',
  title: 'demo/image-resize: 3 abandoned jobs',
  queue: 'demo/image-resize',
  explanation: 'Heartbeats stopped.',
  evidence: {},
  recovery: [],
};

const INFO: Finding = { ...STORM, rule: 'dead-queue', severity: 'info', queue: 'demo/legacy' };

/** A queue with a server-like write protocol: preview issues a token, confirm spends it. */
class FakeQueue implements QueueTools {
  findings: Finding[] = [STORM];
  /** Jobs eligible for the action, by id. Tests mutate this to simulate drift. */
  eligible = new Set(['j1', 'j2']);
  readonly previews: { tool: WriteToolName; jobIds: readonly string[] }[] = [];
  readonly confirms: { tool: WriteToolName; jobIds: readonly string[]; token: string }[] = [];
  readonly reads: string[] = [];
  #issued = new Set<string>();
  #next = 0;

  diagnose() {
    return Promise.resolve({ findings: this.findings });
  }

  readTools(): Promise<ReadTool[]> {
    return Promise.resolve([{ name: 'failed_jobs', description: 'read', inputSchema: { type: 'object' } }]);
  }

  callRead(name: string): Promise<string> {
    this.reads.push(name);
    return Promise.resolve('{"jobs":[{"id":"j1"},{"id":"j2"}]}');
  }

  preview(tool: WriteToolName, queue: string, jobIds: readonly string[]): Promise<WriteResponse> {
    this.previews.push({ tool, jobIds });
    const willChange = jobIds.filter((id) => this.eligible.has(id)).map((id) => ({ id, state: 'failed' }));
    if (willChange.length === 0) return Promise.resolve({ status: 'nothing_to_do' });
    const token = `t${++this.#next}`;
    this.#issued.add(token);
    return Promise.resolve({
      status: 'confirmation_required',
      message: `Retry ${willChange.length} job(s) in queue '${queue}': ${willChange.map((j) => j.id).join(', ')}.`,
      plan: {
        action: tool === 'retry_job' ? 'retry' : 'cancel',
        queue,
        expectedChanges: willChange.length,
        willChange,
        willSkip: [],
        notFound: [],
        target: { database: 'demo' },
        summary: 'summary',
        effect: 'effect',
        warnings: [],
      },
      confirmation: { confirmationToken: token, expiresAt: '' },
    });
  }

  confirm(tool: WriteToolName, _queue: string, jobIds: readonly string[], token: string): Promise<WriteResponse> {
    if (!this.#issued.delete(token)) return Promise.resolve({ status: 'confirmation_rejected' });
    this.confirms.push({ tool, jobIds, token });
    return Promise.resolve({ status: 'executed', changed: [...jobIds] });
  }
}

class FakeAnalyst implements Analyst {
  calls = 0;
  constructor(
    private readonly proposal: Proposal,
    private readonly evidence: string[] = ['j1', 'j2'],
  ) {}

  async analyse(finding: Finding, tools: QueueTools): Promise<Analysis> {
    this.calls++;
    await tools.callRead('failed_jobs', {});
    return {
      assessment: `assessed ${finding.rule}`,
      humanSteps: ['fix it'],
      proposal: this.proposal,
      toolCalls: [{ name: 'failed_jobs', args: {} }],
      evidenceJobIds: this.evidence,
    };
  }
}

const RETRY: Proposal = {
  action: 'retry_job',
  queue: 'demo/corpus-fill',
  jobIds: ['j1', 'j2'],
  rationale: 'transient',
  risks: 'none',
};
const NONE: Proposal = { action: 'none', queue: null, jobIds: [], rationale: 'quota', risks: '' };

function agent(
  queue: FakeQueue,
  analyst: Analyst,
  checkpointer: BaseCheckpointSaver = new MemorySaver(),
  stateDir?: string,
) {
  return new TriageAgent({
    queue,
    analyst,
    checkpointer,
    stateDir: stateDir ?? mkdtempSync(join(tmpdir(), 'triage-')),
    minSeverity: 'warning',
    cooldownHours: 6,
  });
}

describe('triage graph', () => {
  it('parks a write proposal at approval, with the server preview, and writes nothing', async () => {
    const queue = new FakeQueue();
    const [view] = await agent(queue, new FakeAnalyst(RETRY)).poll();

    expect(view?.record.status).toBe('awaiting_approval');
    expect(view?.approval?.serverPreview).toContain("Retry 2 job(s) in queue 'demo/corpus-fill'");
    expect(view?.approval?.proposal.jobIds).toEqual(['j1', 'j2']);
    expect(queue.previews).toHaveLength(1);
    expect(queue.confirms).toEqual([]);
  });

  it('executes exactly the approved plan, once, only after approval', async () => {
    const queue = new FakeQueue();
    const triage = agent(queue, new FakeAnalyst(RETRY));
    const [view] = await triage.poll();

    const done = await triage.decide(view!.record.id, { decision: 'approve', by: 'ethan' });
    expect(done.record.status).toBe('executed');
    // A fresh preview at execute time, then one confirm with that fresh token.
    expect(queue.previews).toHaveLength(2);
    expect(queue.confirms).toEqual([{ tool: 'retry_job', jobIds: ['j1', 'j2'], token: 't2' }]);
    await expect(triage.decide(view!.record.id, { decision: 'approve', by: 'ethan' })).rejects.toThrow(
      /not awaiting approval/,
    );
    expect(queue.confirms).toHaveLength(1);
  });

  it('rejecting changes nothing and records who declined', async () => {
    const queue = new FakeQueue();
    const triage = agent(queue, new FakeAnalyst(RETRY));
    const [view] = await triage.poll();
    const done = await triage.decide(view!.record.id, { decision: 'reject', by: 'ethan', note: 'wait for quota' });
    expect(done.record.status).toBe('declined');
    expect(done.record.detail).toContain('wait for quota');
    expect(queue.confirms).toEqual([]);
    expect(readFileSync(done.record.reportPath!, 'utf8')).toContain('reject by ethan: wait for quota');
  });

  it('"no write" goes straight to an incident note, with no preview and no approval', async () => {
    const queue = new FakeQueue();
    const [view] = await agent(queue, new FakeAnalyst(NONE)).poll();
    expect(view?.record.status).toBe('no_action');
    expect(view?.approval).toBeNull();
    expect(queue.previews).toEqual([]);
    expect(readFileSync(view!.record.reportPath!, 'utf8')).toContain('fix it');
  });

  it('drops a proposal naming job ids the analyst never saw', async () => {
    const queue = new FakeQueue();
    const analyst = new FakeAnalyst({ ...RETRY, jobIds: ['j1', 'invented'] });
    const [view] = await agent(queue, analyst).poll();
    expect(view?.record.status).toBe('no_action');
    expect(view?.record.detail).toMatch(/never appeared in any tool result: invented/);
    expect(queue.previews).toEqual([]);
  });

  it('asks again, and writes nothing, when the plan moved after approval', async () => {
    const queue = new FakeQueue();
    const triage = agent(queue, new FakeAnalyst(RETRY));
    const [view] = await triage.poll();
    queue.eligible.delete('j2'); // someone else retried j2 meanwhile

    const again = await triage.decide(view!.record.id, { decision: 'approve', by: 'ethan' });
    expect(again.record.status).toBe('awaiting_approval');
    expect(again.approval?.note).toMatch(/queue changed after you approved/);
    expect(again.approval?.serverPreview).toContain('Retry 1 job(s)');
    expect(queue.confirms).toEqual([]);

    const done = await triage.decide(view!.record.id, { decision: 'approve', by: 'ethan' });
    expect(done.record.status).toBe('executed');
    expect(queue.confirms[0]?.jobIds).toEqual(['j1', 'j2']);
  });

  it('reports "no longer applicable" when nothing is eligible by execute time', async () => {
    const queue = new FakeQueue();
    const triage = agent(queue, new FakeAnalyst(RETRY));
    const [view] = await triage.poll();
    queue.eligible.clear();
    const done = await triage.decide(view!.record.id, { decision: 'approve', by: 'ethan' });
    expect(done.record.status).toBe('no_action');
    expect(queue.confirms).toEqual([]);
  });

  it('survives the process: a new agent on the same checkpoint file resumes the parked incident', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'triage-durable-'));
    const file = join(stateDir, 'checkpoints.sqlite');
    const firstAnalyst = new FakeAnalyst(RETRY);
    const [view] = await agent(new FakeQueue(), firstAnalyst, SqliteSaver.fromConnString(file), stateDir).poll();

    // Later, another process: new queue client, new server, new analyst.
    const laterQueue = new FakeQueue();
    const laterAnalyst = new FakeAnalyst(NONE);
    const later = agent(laterQueue, laterAnalyst, SqliteSaver.fromConnString(file), stateDir);
    expect((await later.pending()).map((v) => v.record.id)).toEqual([view!.record.id]);

    const done = await later.decide(view!.record.id, { decision: 'approve', by: 'ethan' });
    expect(done.record.status).toBe('executed');
    expect(laterAnalyst.calls).toBe(0); // the analysis was checkpointed, not redone
    expect(laterQueue.confirms).toHaveLength(1);
  });

  it('records a failed analysis, carries on with the rest, and retries it on the next poll', async () => {
    const queue = new FakeQueue();
    queue.findings = [STORM, OVERRUN];
    let failures = 1;
    const flaky: Analyst = {
      analyse: (finding, tools) => {
        if (failures-- > 0) return Promise.reject(new Error('credit balance is too low'));
        return new FakeAnalyst(NONE).analyse(finding, tools);
      },
    };
    const triage = agent(queue, flaky);
    const first = await triage.poll();
    expect(first.map((v) => v.record.status)).toEqual(['error', 'no_action']);
    expect(first[0]?.record.detail).toMatch(/credit balance/);
    const second = await triage.poll();
    expect(second.map((v) => [v.record.rule, v.record.status])).toEqual([['retry-storm', 'no_action']]);
    expect(queue.confirms).toEqual([]);
  });

  it('opens one incident per problem, skips info findings, and does not re-raise while one is pending', async () => {
    const queue = new FakeQueue();
    queue.findings = [STORM, OVERRUN, INFO];
    const triage = agent(queue, new FakeAnalyst(NONE));
    const first = await triage.poll();
    expect(first.map((v) => v.record.rule).sort()).toEqual(['retry-storm', 'stuck-jobs']);
    expect(await triage.poll()).toEqual([]);
  });
});

describe('validateProposal', () => {
  it('rejects a queue other than the finding', () => {
    const { proposal, note } = validateProposal({ ...RETRY, queue: 'demo/email' }, STORM, ['j1', 'j2']);
    expect(proposal.action).toBe('none');
    expect(note).toMatch(/targets queue 'demo\/email'/);
  });

  it('dedupes ids and passes a grounded proposal through', () => {
    const { proposal, note } = validateProposal({ ...RETRY, jobIds: ['j1', 'j1'] }, STORM, ['j1']);
    expect(note).toBeNull();
    expect(proposal.jobIds).toEqual(['j1']);
  });
});

describe('extractJobIds', () => {
  it('finds uuids anywhere and id fields in JSON', () => {
    const text = JSON.stringify({
      jobs: [{ id: 42 }, { id: '7c9e6679-7425-40de-944b-e07fc1f90ae7' }],
      note: 'see 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed',
    });
    expect(extractJobIds(text).sort()).toEqual(
      ['1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', '42', '7c9e6679-7425-40de-944b-e07fc1f90ae7'].sort(),
    );
  });
});

describe('McpQueueTools', () => {
  it('never offers the analyst a write tool, even one mis-annotated as read-only', async () => {
    const server = new McpServer({ name: 'fake', version: '0' });
    const ok = () => Promise.resolve({ content: [{ type: 'text' as const, text: '{}' }] });
    server.registerTool('failed_jobs', { annotations: { readOnlyHint: true } }, ok);
    server.registerTool('cancel_job', { annotations: { readOnlyHint: false } }, ok);
    server.registerTool('retry_job', { annotations: { readOnlyHint: true }, inputSchema: { q: z.string() } }, ok);
    server.registerTool('mystery', {}, ok);

    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const tools = McpQueueTools.fromClient(client);

    expect((await tools.readTools()).map((t) => t.name)).toEqual(['failed_jobs']);
    await expect(tools.callRead('retry_job', {})).rejects.toThrow(/not a read-only tool/);
  });

  it('reports writes as disabled when the server has no write tools', async () => {
    const server = new McpServer({ name: 'fake', version: '0' });
    server.registerTool('diagnose', { annotations: { readOnlyHint: true } }, () =>
      Promise.resolve({ content: [{ type: 'text' as const, text: '{"findings":[]}' }] }),
    );
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const preview = await McpQueueTools.fromClient(client).preview('retry_job', 'q', ['j1']);
    expect(preview.status).toBe('writes_disabled');
  });
});
