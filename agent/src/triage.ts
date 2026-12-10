import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';

import { buildTriageGraph, type ApprovalRequest, type TriageGraph, type TriageStateType } from './graph.js';
import { Ledger, type IncidentRecord } from './ledger.js';
import { renderIncident } from './report.js';
import type { Analyst, ApprovalDecision, Finding, QueueTools, Severity } from './types.js';

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

export interface TriageAgentOptions {
  readonly queue: QueueTools;
  readonly analyst: Analyst;
  readonly checkpointer: BaseCheckpointSaver;
  readonly stateDir: string;
  readonly minSeverity: Severity;
  readonly cooldownHours: number;
  readonly now?: () => Date;
}

export interface IncidentView {
  readonly record: IncidentRecord;
  readonly approval: ApprovalRequest | null;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

/**
 * Drives incidents through the graph and keeps the ledger and incident notes
 * in step with each thread's checkpointed state.
 */
export class TriageAgent {
  readonly #graph: TriageGraph;
  readonly #ledger: Ledger;
  readonly #options: TriageAgentOptions;
  readonly #now: () => Date;

  constructor(options: TriageAgentOptions) {
    this.#options = options;
    this.#graph = buildTriageGraph({ queue: options.queue, analyst: options.analyst }, options.checkpointer);
    this.#ledger = new Ledger(join(options.stateDir, 'incidents.json'));
    this.#now = options.now ?? (() => new Date());
  }

  get ledger(): Ledger {
    return this.#ledger;
  }

  /** One watch cycle: diagnose, and open an incident for each new finding worth a human's time. */
  async poll(): Promise<IncidentView[]> {
    const { findings } = await this.#options.queue.diagnose();
    const minRank = SEVERITY_RANK[this.#options.minSeverity];
    const fresh = findings.filter(
      (finding) =>
        SEVERITY_RANK[finding.severity] >= minRank &&
        this.#ledger.shouldTriage(finding, this.#now(), this.#options.cooldownHours),
    );

    const views: IncidentView[] = [];
    for (const finding of fresh) views.push(await this.open(finding));
    return views;
  }

  async open(finding: Finding): Promise<IncidentView> {
    const now = this.#now();
    const id = `${now.toISOString().slice(0, 10)}-${slug(finding.rule)}-${slug(finding.queue ?? 'all')}-${randomBytes(2).toString('hex')}`;
    this.#ledger.open(id, finding, now);
    try {
      await this.#graph.invoke({ incidentId: id, finding }, this.#config(id));
    } catch (err) {
      // Record it and move on: one finding the model could not analyse (an
      // API outage, a refusal) must not stop the others from being triaged.
      // Nothing was written: writes only happen after approval, in decide().
      const detail = err instanceof Error ? err.message : String(err);
      return { record: this.#ledger.update(id, { status: 'error', detail }, this.#now()), approval: null };
    }
    return this.#sync(id);
  }

  /** Resume a parked incident with a human's decision. The only path to a write. */
  async decide(id: string, decision: ApprovalDecision): Promise<IncidentView> {
    const view = await this.view(id);
    if (view.approval === null) {
      throw new Error(`Incident ${id} is not awaiting approval (status: ${view.record.status}).`);
    }
    await this.#graph.invoke(new Command({ resume: decision }), this.#config(id));
    return this.#sync(id);
  }

  async view(id: string): Promise<IncidentView> {
    const record = this.#ledger.get(id);
    if (record === undefined) throw new Error(`No incident ${id}`);
    return { record, approval: await this.#pendingApproval(id) };
  }

  async pending(): Promise<IncidentView[]> {
    const awaiting = this.#ledger.all().filter((record) => record.status === 'awaiting_approval');
    return Promise.all(awaiting.map((record) => this.view(record.id)));
  }

  #config(id: string) {
    return { configurable: { thread_id: id } };
  }

  async #pendingApproval(id: string): Promise<ApprovalRequest | null> {
    const snapshot = await this.#graph.getState(this.#config(id));
    for (const task of snapshot.tasks) {
      for (const pending of task.interrupts) return pending.value as ApprovalRequest;
    }
    return null;
  }

  async #sync(id: string): Promise<IncidentView> {
    const snapshot = await this.#graph.getState(this.#config(id));
    const state = snapshot.values as TriageStateType;
    const approval = await this.#pendingApproval(id);

    const dir = join(this.#options.stateDir, 'incidents');
    mkdirSync(dir, { recursive: true });
    const reportPath = join(dir, `${id}.md`);
    writeFileSync(reportPath, renderIncident(state, approval));

    const record = this.#ledger.update(
      id,
      approval !== null
        ? { status: 'awaiting_approval', detail: approval.serverPreview.split('\n')[0] ?? '', reportPath }
        : {
            status: state.outcome?.status ?? 'error',
            detail: state.outcome?.detail ?? 'The graph stopped without an outcome.',
            reportPath,
          },
      this.#now(),
    );
    return { record, approval };
  }
}
