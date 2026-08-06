import { serializeError, type Logger } from '../logger.js';
import type { LogEntry, LogFetchResult, LogProvider, LogQuery } from './types.js';

const DEFAULT_ENDPOINT = 'https://api.axiom.co/v1/datasets/_apl?format=tabular';
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Axiom dataset names allow hyphens, so the SQL identifier grammar does not
 * apply — but the name is interpolated into the APL source selector, so it
 * still has to be constrained.
 */
const DATASET_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export interface AxiomConfig {
  /** Read-capable token (a PAT, or an API token with Query on the dataset). */
  readonly token: string;
  readonly dataset: string;
  /** Required by PATs and most advanced API tokens. */
  readonly orgId: string;
  /** Field carrying the queue name. Defaults to `job`. */
  readonly queueField: string;
  readonly endpoint?: string;
}

/**
 * Axiom's tabular APL response is columnar: one array per field. Zip it back
 * into rows so callers can read by name.
 */
interface TabularResponse {
  tables?: {
    fields?: { name: string; type: string }[];
    columns?: unknown[][];
  }[];
}

export function tabularToRows(body: TabularResponse): Record<string, unknown>[] {
  const table = body.tables?.[0];
  if (table === undefined) return [];
  const fields = table.fields ?? [];
  const columns = table.columns ?? [];
  if (fields.length === 0 || columns.length === 0) return [];

  const rowCount = columns[0]?.length ?? 0;
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < rowCount; i++) {
    const row: Record<string, unknown> = {};
    for (let f = 0; f < fields.length; f++) {
      const name = fields[f]?.name;
      if (name === undefined) continue;
      row[name] = columns[f]?.[i] ?? null;
    }
    rows.push(row);
  }
  return rows;
}

function str(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/**
 * Reads warn/error lines from an Axiom dataset and attributes them to queues.
 *
 * The queue field is configurable because there is no cross-ecosystem
 * convention for it — showbook binds `job` on the child logger, others use
 * `queue` or `task`. Getting it wrong means every line comes back
 * unattributed rather than wrong, which is the safe failure direction.
 */
export class AxiomLogProvider implements LogProvider {
  readonly name = 'axiom';
  readonly configured = true;

  readonly #config: AxiomConfig;
  readonly #logger: Logger;

  constructor(config: AxiomConfig, logger: Logger) {
    if (!DATASET_RE.test(config.dataset)) {
      throw new Error(
        `Refusing to query an Axiom dataset with an unexpected name: ${JSON.stringify(config.dataset)}`,
      );
    }
    this.#config = config;
    this.#logger = logger;
  }

  async fetchQueueLogs(query: LogQuery): Promise<LogFetchResult> {
    const startedAt = Date.now();
    const apl = this.#buildApl(query);

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(this.#config.endpoint ?? DEFAULT_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.#config.token}`,
          'X-AXIOM-ORG-ID': this.#config.orgId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ apl }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const error = `axiom http ${response.status}: ${text.slice(0, 200)}`;
        this.#logger.warn('Axiom query failed', {
          event: 'logs.axiom.http_error',
          status: response.status,
        });
        return { ok: false, skipped: false, entries: [], error, durationMs: Date.now() - startedAt };
      }

      const body = (await response.json()) as TabularResponse;
      const entries = tabularToRows(body).map((row): LogEntry => ({
        timestamp: str(row['_time']) ?? new Date(0).toISOString(),
        level: str(row['level']),
        message: str(row['msg']) ?? str(row['message']),
        event: str(row['event']),
        queue: str(row['queue_name']),
        jobId: str(row['jobId']) ?? str(row['job_id']),
      }));

      return { ok: true, skipped: false, entries, durationMs: Date.now() - startedAt };
    } catch (err) {
      this.#logger.warn('Axiom query threw', {
        event: 'logs.axiom.failed',
        err: serializeError(err),
      });
      return {
        ok: false,
        skipped: false,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Queue names are matched in APL rather than filtered client-side so the
   * row cap applies to relevant lines, not to whatever happened to be newest.
   * They are embedded as quoted literals with quotes and backslashes escaped —
   * APL has no bind parameters.
   */
  #buildApl(query: LogQuery): string {
    const { dataset, queueField } = this.#config;
    const field = `['${queueField.replace(/'/g, "\\'")}']`;

    const queueFilter =
      query.queues.length === 0
        ? ''
        : ` and ${field} in (${query.queues
            .map((queue) => `"${queue.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
            .join(', ')})`;

    return [
      `['${dataset}']`,
      `| where _time > ago(${Math.max(1, Math.round(query.windowSeconds))}s)`,
      `| where level in ("warn", "error", "fatal")${queueFilter}`,
      `| extend queue_name = ${field}`,
      '| project _time, level, msg, event, queue_name, jobId',
      '| order by _time desc',
      `| limit ${Math.max(1, Math.round(query.limit))}`,
    ].join(' ');
  }
}
