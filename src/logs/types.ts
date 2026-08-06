/**
 * Log correlation.
 *
 * Queue state says *that* a job failed. Application logs usually say *why*.
 * A finding that can quote the log line behind a failure is materially more
 * useful than one that can only quote a row — so this is a pluggable seam
 * rather than a hard dependency, because it costs a second credential and a
 * vendor, and the server must stay fully useful without one.
 */

export interface LogEntry {
  readonly timestamp: string;
  readonly level: string | null;
  readonly message: string | null;
  /** Structured event name, where the logger emits one. */
  readonly event: string | null;
  /** Queue the line belongs to, when it can be attributed. */
  readonly queue: string | null;
  readonly jobId: string | null;
}

export interface LogQuery {
  /** Queues to correlate against; empty means "any". */
  readonly queues: readonly string[];
  readonly windowSeconds: number;
  readonly limit: number;
}

export interface LogFetchResult {
  /** True when a request was made and succeeded. */
  readonly ok: boolean;
  /**
   * True when no provider is configured. Distinct from a failure: "we did not
   * look" and "we looked and found nothing" must not be conflated, or an
   * absent log line reads as evidence of absence.
   */
  readonly skipped: boolean;
  readonly entries: readonly LogEntry[];
  readonly error?: string;
  readonly durationMs: number;
}

export interface LogProvider {
  readonly name: string;
  readonly configured: boolean;
  fetchQueueLogs(query: LogQuery): Promise<LogFetchResult>;
}

/** Correlated logs as carried on a snapshot. */
export interface LogCorrelation {
  readonly provider: string;
  readonly configured: boolean;
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly error: string | null;
  /** Entries grouped by the queue they were attributed to. */
  readonly byQueue: Readonly<Record<string, readonly LogEntry[]>>;
  /** Entries that could not be attributed to any queue. */
  readonly unattributed: readonly LogEntry[];
}

export const EMPTY_CORRELATION: LogCorrelation = {
  provider: 'none',
  configured: false,
  ok: false,
  skipped: true,
  error: null,
  byQueue: {},
  unattributed: [],
};

/** Bucket entries by queue so a rule can pull just its own. */
export function correlate(
  provider: LogProvider,
  result: LogFetchResult,
): LogCorrelation {
  const byQueue: Record<string, LogEntry[]> = {};
  const unattributed: LogEntry[] = [];

  for (const entry of result.entries) {
    if (entry.queue === null || entry.queue === '') {
      unattributed.push(entry);
      continue;
    }
    (byQueue[entry.queue] ??= []).push(entry);
  }

  return {
    provider: provider.name,
    configured: provider.configured,
    ok: result.ok,
    skipped: result.skipped,
    error: result.error ?? null,
    byQueue,
    unattributed,
  };
}

/** Used when no provider is configured. Never fails, never pretends to look. */
export class NullLogProvider implements LogProvider {
  readonly name = 'none';
  readonly configured = false;

  fetchQueueLogs(): Promise<LogFetchResult> {
    return Promise.resolve({ ok: false, skipped: true, entries: [], durationMs: 0 });
  }
}
