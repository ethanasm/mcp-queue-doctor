import { describe, expect, it } from 'vitest';

import {
  QueryTimeoutError,
  RateLimitedError,
  TransportAuthError,
  TransportError,
  WriteAttemptedError,
} from '../src/db/errors.js';
import { HttpSqlPool, type FetchLike } from '../src/db/http.js';
import { ReadOnlyDb, SESSION_CONTROL_STATEMENTS } from '../src/db/readonly.js';

interface Recorded {
  url: string;
  body: { query: string; params: unknown[] };
  authorization: string | undefined;
}

/**
 * Records every request and replies from a script, so the tests assert on what
 * actually crosses the wire rather than on the transport's internal state.
 */
function fakeFetch(
  responder: (call: Recorded, index: number) => Response,
): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: FetchLike = (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    // The transport always sends a JSON string body; anything else is the bug
    // this assertion is here to catch, rather than something to coerce past.
    if (typeof init.body !== 'string') {
      throw new TypeError(`expected a serialized JSON body, got ${typeof init.body}`);
    }
    const call: Recorded = {
      url,
      body: JSON.parse(init.body) as Recorded['body'],
      authorization: headers['authorization'],
    };
    calls.push(call);
    return Promise.resolve(responder(call, calls.length - 1));
  };
  return { fetch, calls };
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

const CONFIG = {
  url: 'https://app.example/api/admin/sql',
  token: 'tok-abc',
  requestTimeoutMs: 5_000,
};

function poolWith(responder: (call: Recorded, index: number) => Response) {
  const { fetch, calls } = fakeFetch(responder);
  return { pool: new HttpSqlPool(CONFIG, fetch), calls };
}

describe('HttpSqlPool', () => {
  it('sends the query and its bind parameters, with the bearer token', async () => {
    const { pool, calls } = poolWith(() => json({ rows: [{ n: 1 }], truncated: false }));
    const client = await pool.connect();

    await client.query('select $1::int as n', [1]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(CONFIG.url);
    expect(calls[0]?.authorization).toBe('Bearer tok-abc');
    expect(calls[0]?.body).toEqual({ query: 'select $1::int as n', params: [1] });
  });

  it('never forwards transaction control — the endpoint owns its own transaction', async () => {
    const { pool, calls } = poolWith(() => json({ rows: [] }));
    const client = await pool.connect();

    for (const statement of SESSION_CONTROL_STATEMENTS) {
      const result = await client.query(statement, ['5000']);
      expect(result.rows).toEqual([]);
    }

    expect(calls).toEqual([]);
  });

  it('surfaces the endpoint row cap so a short result is never mistaken for the whole answer', async () => {
    const { pool } = poolWith(() => json({ rows: [{ a: 1 }], truncated: true }));
    const client = await pool.connect();

    await expect(client.query('select 1')).resolves.toEqual({
      rows: [{ a: 1 }],
      truncated: true,
    });
  });

  it.each([
    [401, { error: 'unauthorized' }, TransportAuthError],
    [403, { error: 'unauthorized' }, TransportAuthError],
    [504, { error: 'timeout' }, QueryTimeoutError],
    [422, { error: 'query_rejected', details: 'verb "INSERT" not allowed' }, WriteAttemptedError],
    [429, { error: 'rate_limited' }, RateLimitedError],
  ] as const)('maps HTTP %i onto the same error type a direct connection would raise', async (
    status,
    body,
    expected,
  ) => {
    const { pool } = poolWith(() => json(body, { status }));
    const client = await pool.connect();

    await expect(client.query('select 1')).rejects.toBeInstanceOf(expected);
  });

  it('preserves the endpoint details on a rejected statement', async () => {
    const { pool } = poolWith(() =>
      json({ error: 'query_rejected', details: 'verb "INSERT" not allowed' }, { status: 422 }),
    );
    const client = await pool.connect();

    await expect(client.query('insert into t values (1)')).rejects.toThrowError(
      /verb "INSERT" not allowed/,
    );
  });

  it('carries retry-after through so the caller learns how long to wait', async () => {
    const { pool } = poolWith(() =>
      json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '60' } }),
    );
    const client = await pool.connect();

    await expect(client.query('select 1')).rejects.toMatchObject({
      name: 'RateLimitedError',
      retryAfterSeconds: 60,
    });
  });

  it('reports an HTML error page as a transport failure rather than parsing garbage', async () => {
    const { pool } = poolWith(
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    );
    const client = await pool.connect();

    await expect(client.query('select 1')).rejects.toBeInstanceOf(TransportError);
    await expect(client.query('select 1')).rejects.toThrowError(/non-JSON body/);
  });

  it('rejects a 200 that is not a SQL response', async () => {
    const { pool } = poolWith(() => json({ hello: 'world' }));
    const client = await pool.connect();

    await expect(client.query('select 1')).rejects.toThrowError(/without a `rows` array/);
  });

  it('wraps a network failure with the URL it could not reach', async () => {
    const pool = new HttpSqlPool(CONFIG, () => Promise.reject(new Error('ECONNREFUSED')));
    const client = await pool.connect();

    await expect(client.query('select 1')).rejects.toThrowError(
      /could not reach the SQL endpoint at https:\/\/app\.example/,
    );
  });
});

describe('ReadOnlyDb over the HTTP transport', () => {
  it('issues exactly one request per query, having swallowed the envelope', async () => {
    const { pool, calls } = poolWith(() => json({ rows: [{ ok: true }] }));
    const db = new ReadOnlyDb(pool, { statementTimeoutMs: 5_000, maxRows: 500 });

    const result = await db.query('select ok from t where id = $1', [7]);

    expect(result.rows).toEqual([{ ok: true }]);
    expect(calls.map((c) => c.body.query)).toEqual(['select ok from t where id = $1']);
  });

  it('keeps the endpoint truncation flag even when our own cap did not bite', async () => {
    const { pool } = poolWith(() => json({ rows: [{ a: 1 }], truncated: true }));
    const db = new ReadOnlyDb(pool, { statementTimeoutMs: 5_000, maxRows: 500 });

    const result = await db.query('select 1');

    expect(result.rowCount).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it('does not re-wrap a typed transport error into a generic one', async () => {
    const { pool } = poolWith(() => json({ error: 'rate_limited' }, { status: 429 }));
    const db = new ReadOnlyDb(pool, { statementTimeoutMs: 5_000, maxRows: 500 });

    await expect(db.query('select 1')).rejects.toMatchObject({ name: 'RateLimitedError' });
  });
});
