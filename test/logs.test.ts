import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { AxiomLogProvider, tabularToRows } from '../src/logs/axiom.js';
import { correlate, NullLogProvider, type LogEntry } from '../src/logs/types.js';

const silent = createLogger('silent');
const DB_URL = 'postgres://u:p@localhost:5432/app';

function axiom(): AxiomLogProvider {
  return new AxiomLogProvider(
    { token: 'xapt-test', dataset: 'app-prod', orgId: 'acme', queueField: 'job' },
    silent,
  );
}

/** Axiom's tabular response, in the columnar shape it really returns. */
function tabularBody(rows: Record<string, unknown>[]): unknown {
  const names = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return {
    tables: [
      {
        fields: names.map((name) => ({ name, type: 'string' })),
        columns: names.map((name) => rows.map((row) => row[name] ?? null)),
      },
    ],
  };
}

/** Pull the APL string out of the first stubbed fetch call. */
function aplFrom(fetchMock: ReturnType<typeof vi.fn>): string {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  const raw = init?.body;
  if (typeof raw !== 'string') throw new Error('expected a JSON string request body');
  return (JSON.parse(raw) as { apl: string }).apl;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tabularToRows', () => {
  it('zips columnar fields back into rows', () => {
    const body = tabularBody([
      { _time: 't1', level: 'error', msg: 'boom' },
      { _time: 't2', level: 'warn', msg: 'hmm' },
    ]);

    expect(tabularToRows(body as never)).toEqual([
      { _time: 't1', level: 'error', msg: 'boom' },
      { _time: 't2', level: 'warn', msg: 'hmm' },
    ]);
  });

  it('survives an empty or malformed response', () => {
    expect(tabularToRows({})).toEqual([]);
    expect(tabularToRows({ tables: [] })).toEqual([]);
    expect(tabularToRows({ tables: [{ fields: [], columns: [] }] })).toEqual([]);
  });
});

describe('NullLogProvider', () => {
  it('reports skipped rather than failed', async () => {
    const result = await new NullLogProvider().fetchQueueLogs();

    // "We did not look" must be distinguishable from "we looked and found
    // nothing", or an absent log line reads as evidence of absence.
    expect(result.skipped).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.entries).toEqual([]);
  });
});

describe('correlate', () => {
  const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
    timestamp: '2026-08-05T12:00:00.000Z',
    level: 'error',
    message: 'boom',
    event: 'job.failed',
    queue: 'app/queue',
    jobId: null,
    ...over,
  });

  it('groups entries by queue', () => {
    const result = correlate(new NullLogProvider(), {
      ok: true,
      skipped: false,
      durationMs: 5,
      entries: [entry(), entry({ queue: 'app/other' }), entry()],
    });

    expect(result.byQueue['app/queue']).toHaveLength(2);
    expect(result.byQueue['app/other']).toHaveLength(1);
  });

  it('keeps unattributable lines separately rather than dropping them', () => {
    const result = correlate(new NullLogProvider(), {
      ok: true,
      skipped: false,
      durationMs: 5,
      entries: [entry({ queue: null }), entry({ queue: '' })],
    });

    expect(result.unattributed).toHaveLength(2);
    expect(Object.keys(result.byQueue)).toEqual([]);
  });
});

describe('AxiomLogProvider', () => {
  it('refuses a dataset name that could carry APL', () => {
    expect(
      () =>
        new AxiomLogProvider(
          { token: 't', dataset: 'app"] | project secret', orgId: 'o', queueField: 'job' },
          silent,
        ),
    ).toThrow(/unexpected name/);
  });

  it('scopes the query to the requested queues and window', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(tabularBody([])),
    });
    vi.stubGlobal('fetch', fetchMock);

    await axiom().fetchQueueLogs({ queues: ['app/a', 'app/b'], windowSeconds: 3600, limit: 50 });

    const apl = aplFrom(fetchMock);
    expect(apl).toContain("['app-prod']");
    expect(apl).toContain('ago(3600s)');
    expect(apl).toContain("['job'] in (");
    expect(apl).toContain('"app/a"');
    expect(apl).toContain('limit 50');
    // Filtering happens in APL so the row cap applies to relevant lines
    // rather than to whatever happened to be newest.
    expect(apl).toContain('| where level in ("warn", "error", "fatal")');
  });

  it('escapes quotes in queue names', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(tabularBody([])),
    });
    vi.stubGlobal('fetch', fetchMock);

    await axiom().fetchQueueLogs({ queues: ['weird"name'], windowSeconds: 60, limit: 1 });

    expect(aplFrom(fetchMock)).toContain('weird\\"name');
  });

  it('omits the queue filter when no queues are given', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(tabularBody([])),
    });
    vi.stubGlobal('fetch', fetchMock);

    await axiom().fetchQueueLogs({ queues: [], windowSeconds: 60, limit: 10 });

    // The level filter legitimately contains " in (" — assert specifically
    // that no *queue* predicate was added.
    expect(aplFrom(fetchMock)).not.toContain("['job'] in (");
  });

  it('maps rows into log entries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve(
            tabularBody([
              {
                _time: '2026-08-05T12:00:00.000Z',
                level: 'error',
                msg: 'setlist.fm returned 429',
                event: 'setlistfm.request.failed',
                queue_name: 'enrichment/corpus-fill',
                jobId: 'abc',
              },
            ]),
          ),
      }),
    );

    const result = await axiom().fetchQueueLogs({ queues: [], windowSeconds: 60, limit: 10 });

    expect(result.ok).toBe(true);
    expect(result.entries[0]).toMatchObject({
      level: 'error',
      message: 'setlist.fm returned 429',
      event: 'setlistfm.request.failed',
      queue: 'enrichment/corpus-fill',
      jobId: 'abc',
    });
  });

  it('reports an HTTP failure without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: () => Promise.resolve('forbidden'),
      }),
    );

    const result = await axiom().fetchQueueLogs({ queues: [], windowSeconds: 60, limit: 10 });

    // A dead log backend must never turn a working diagnosis into a failure.
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.error).toMatch(/403/);
  });

  it('reports a network failure without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const result = await axiom().fetchQueueLogs({ queues: [], windowSeconds: 60, limit: 10 });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED/);
  });
});

describe('Axiom configuration', () => {
  it('is absent by default', () => {
    expect(loadConfig({ DATABASE_URL: DB_URL }).axiom).toBeNull();
  });

  it('is built when every setting is present', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_AXIOM_TOKEN: 'xapt-1',
      QUEUE_DOCTOR_AXIOM_DATASET: 'app-prod',
      QUEUE_DOCTOR_AXIOM_ORG_ID: 'acme',
    });

    expect(config.axiom).toMatchObject({ dataset: 'app-prod', orgId: 'acme', queueField: 'job' });
  });

  it('allows the queue field to be renamed', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_AXIOM_TOKEN: 'xapt-1',
      QUEUE_DOCTOR_AXIOM_DATASET: 'app-prod',
      QUEUE_DOCTOR_AXIOM_ORG_ID: 'acme',
      QUEUE_DOCTOR_AXIOM_QUEUE_FIELD: 'task_name',
    });

    expect(config.axiom?.queueField).toBe('task_name');
  });

  it('rejects a half-configured backend rather than silently disabling it', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_AXIOM_TOKEN: 'xapt-1' }),
    ).toThrow(ConfigError);

    try {
      loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_AXIOM_DATASET: 'app-prod' });
      expect.unreachable('expected ConfigError');
    } catch (err) {
      expect((err as ConfigError).problems.join(' ')).toMatch(/QUEUE_DOCTOR_AXIOM_TOKEN/);
    }
  });
});
