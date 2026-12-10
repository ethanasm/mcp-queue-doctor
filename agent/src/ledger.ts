import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { OutcomeStatus } from './graph.js';
import type { Finding } from './types.js';

export type IncidentStatus = 'triaging' | 'awaiting_approval' | OutcomeStatus | 'error';

export interface IncidentRecord {
  readonly id: string;
  readonly fingerprint: string;
  readonly rule: string;
  readonly queue: string | null;
  readonly severity: string;
  readonly title: string;
  status: IncidentStatus;
  detail: string;
  readonly createdAt: string;
  updatedAt: string;
  reportPath: string | null;
}

/**
 * Which findings have already been triaged, so a watcher polling every minute
 * raises one incident per problem rather than one per poll.
 *
 * Keyed on rule + queue rather than the finding title, because titles carry
 * live counts ("140 failures") that change between polls while the problem
 * stays the same. A finding is triaged again only once its last incident is
 * settled and older than the cooldown, or never while one awaits approval.
 */
export class Ledger {
  readonly #path: string;
  #records: IncidentRecord[];

  constructor(path: string) {
    this.#path = path;
    try {
      this.#records = JSON.parse(readFileSync(path, 'utf8')) as IncidentRecord[];
    } catch {
      this.#records = [];
    }
  }

  static fingerprint(finding: Pick<Finding, 'rule' | 'queue'>): string {
    return `${finding.rule}|${finding.queue ?? '*'}`;
  }

  shouldTriage(finding: Finding, now: Date, cooldownHours: number): boolean {
    const fingerprint = Ledger.fingerprint(finding);
    const latest = this.#records
      .filter((record) => record.fingerprint === fingerprint)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (latest === undefined) return true;
    if (latest.status === 'awaiting_approval' || latest.status === 'triaging') return false;
    // A failed triage (the model was unreachable, say) never reached a human,
    // so it does not earn a cooldown: try again on the next poll.
    if (latest.status === 'error') return true;
    return now.getTime() - Date.parse(latest.updatedAt) > cooldownHours * 3_600_000;
  }

  open(id: string, finding: Finding, now: Date): IncidentRecord {
    const record: IncidentRecord = {
      id,
      fingerprint: Ledger.fingerprint(finding),
      rule: finding.rule,
      queue: finding.queue,
      severity: finding.severity,
      title: finding.title,
      status: 'triaging',
      detail: '',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      reportPath: null,
    };
    this.#records.push(record);
    this.#save();
    return record;
  }

  update(id: string, patch: Partial<Pick<IncidentRecord, 'status' | 'detail' | 'reportPath'>>, now: Date): IncidentRecord {
    const record = this.get(id);
    if (record === undefined) throw new Error(`No incident ${id}`);
    Object.assign(record, patch, { updatedAt: now.toISOString() });
    this.#save();
    return record;
  }

  get(id: string): IncidentRecord | undefined {
    return this.#records.find((record) => record.id === id);
  }

  all(): readonly IncidentRecord[] {
    return this.#records;
  }

  #save(): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.#records, null, 2)}\n`);
    renameSync(tmp, this.#path);
  }
}
