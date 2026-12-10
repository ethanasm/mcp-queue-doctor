import { describe, expect, it } from 'vitest';

import { currentSignal, runWithSignal } from '../src/db/cancellation.js';
import { QueryCancelledError, QueryTimeoutError } from '../src/db/errors.js';
import { HttpSqlPool, type FetchLike } from '../src/db/http.js';
import { ReadOnlyDb, type ClientPool, type QueryableClient } from '../src/db/readonly.js';

const CANCEL_SQL = 'select pg_cancel_backend($1)';

function queryCanceled(): Error & { code: string } {
  return Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
}

/**
 * Two kinds of client from one pool: the first `connect()` gets the worker,
 * whose `select slow` hangs until a `pg_cancel_backend` naming its pid arrives
 * on a later connection, the way a real backend would. Every event is logged in
 * order so the tests can check what happened before the worker was released.
 */
function cancellablePool(pid = 4242) {
  const events: string[] = [];
  let failSlow: ((err: Error) => void) | undefined;
  let connects = 0;

  const worker: QueryableClient = {
    processID: pid,
    query(text) {
      events.push(`worker: ${text}`);
      if (text === 'select slow') {
        return new Promise((_resolve, reject) => {
          failSlow = reject;
        });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {
      events.push('worker released');
    },
  };

  const canceller = (): QueryableClient => ({
    query(text, values = []) {
      events.push(`canceller: ${text} ${JSON.stringify(values)}`);
      if (text === CANCEL_SQL && values[0] === pid) failSlow?.(queryCanceled());
      return Promise.resolve({ rows: [{ pg_cancel_backend: true }] });
    },
    release() {
      events.push('canceller released');
    },
  });

  const pool: ClientPool = {
    connect() {
      connects += 1;
      return Promise.resolve(connects === 1 ? worker : canceller());
    },
    end: () => Promise.resolve(),
  };

  return { pool, events, connects: () => connects };
}

function db(pool: ClientPool): ReadOnlyDb {
  return new ReadOnlyDb(pool, { statementTimeoutMs: 5000, maxRows: 500 });
}

/** Resolves once `predicate` holds, checking after each microtask turn. */
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !predicate(); i++) await new Promise((r) => setImmediate(r));
  if (!predicate()) throw new Error('condition never held');
}

describe('cancelling a query in flight', () => {
  it('cancels the running statement on its own backend and reports a cancel, not a timeout', async () => {
    const { pool, events } = cancellablePool();
    const controller = new AbortController();

    const pending = runWithSignal(controller.signal, () => db(pool).query('select slow'));
    await until(() => events.includes('worker: select slow'));
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(QueryCancelledError);
    expect(events).toContain(`canceller: ${CANCEL_SQL} [4242]`);
    // The cancel is delivered and its connection returned before the worker
    // goes back to the pool, so it cannot stop whoever borrows that backend next.
    expect(events.indexOf('canceller released')).toBeLessThan(events.indexOf('worker released'));
  });

  it('does not connect at all when the call was already cancelled', async () => {
    const { pool, connects } = cancellablePool();
    const controller = new AbortController();
    controller.abort();

    await expect(
      runWithSignal(controller.signal, () => db(pool).query('select slow')),
    ).rejects.toBeInstanceOf(QueryCancelledError);
    expect(connects()).toBe(0);
  });

  it('skips the statement when the cancel lands during transaction setup', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const worker: QueryableClient = {
      processID: 7,
      query(text) {
        events.push(text);
        if (text === 'BEGIN READ ONLY') controller.abort();
        return Promise.resolve({ rows: [] });
      },
      release() {},
    };
    let first = true;
    const pool: ClientPool = {
      connect() {
        const client = first ? worker : { query: () => Promise.resolve({ rows: [] }), release() {} };
        first = false;
        return Promise.resolve(client);
      },
      end: () => Promise.resolve(),
    };

    await expect(
      runWithSignal(controller.signal, () => db(pool).query('select slow')),
    ).rejects.toBeInstanceOf(QueryCancelledError);
    expect(events).not.toContain('select slow');
    expect(events.at(-1)).toBe('ROLLBACK');
  });

  it('still reports a statement timeout as a timeout when nothing was cancelled', async () => {
    const worker: QueryableClient = {
      query: (text) =>
        text === 'select slow' ? Promise.reject(queryCanceled()) : Promise.resolve({ rows: [] }),
      release() {},
    };
    const pool: ClientPool = { connect: () => Promise.resolve(worker), end: () => Promise.resolve() };

    await expect(db(pool).query('select slow')).rejects.toBeInstanceOf(QueryTimeoutError);
  });

  it('leaves queries outside a cancellable call alone', async () => {
    expect(currentSignal()).toBeUndefined();
    const { pool, events } = cancellablePool();
    await db(pool).query('select fast');
    expect(events.some((e) => e.startsWith('canceller'))).toBe(false);
  });
});

describe('cancelling over the HTTP transport', () => {
  const CONFIG = { url: 'https://example.test/sql', token: 't', requestTimeoutMs: 30_000 };

  /** A fetch that only answers `select fast`; anything else waits for its abort. */
  const hangingFetch: FetchLike = (_url, init) => {
    const body = JSON.parse(init.body as string) as { query: string };
    if (body.query === 'select fast') {
      return Promise.resolve(new Response(JSON.stringify({ rows: [{ ok: 1 }] }), { status: 200 }));
    }
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  };

  it('aborts the request for the cancelled call and no other', async () => {
    const http = db(new HttpSqlPool(CONFIG, hangingFetch));
    const controller = new AbortController();

    const cancelled = runWithSignal(controller.signal, () => http.query('select slow'));
    const unrelated = http.query('select fast');
    await new Promise((r) => setImmediate(r));
    controller.abort();

    await expect(cancelled).rejects.toBeInstanceOf(QueryCancelledError);
    await expect(unrelated).resolves.toMatchObject({ rows: [{ ok: 1 }] });
  });
});
