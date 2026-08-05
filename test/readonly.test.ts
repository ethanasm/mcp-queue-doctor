import { describe, expect, it } from 'vitest';

import {
  MissingRelationError,
  QueryTimeoutError,
  WriteAttemptedError,
} from '../src/db/errors.js';
import { ReadOnlyDb, type ClientPool, type QueryableClient } from '../src/db/readonly.js';

interface ScriptedResponse {
  rows?: unknown[];
  throws?: Error;
}

/**
 * A client that records every statement it is asked to run, so the tests can
 * assert on the exact transaction envelope rather than trusting it.
 */
class FakeClient implements QueryableClient {
  readonly statements: Array<{ text: string; values: readonly unknown[] }> = [];
  released = false;

  constructor(private readonly responder: (text: string) => ScriptedResponse) {}

  query(text: string, values: readonly unknown[] = []): Promise<{ rows: unknown[] }> {
    this.statements.push({ text, values });
    const response = this.responder(text);
    if (response.throws !== undefined) return Promise.reject(response.throws);
    return Promise.resolve({ rows: response.rows ?? [] });
  }

  release(): void {
    this.released = true;
  }
}

class FakePool implements ClientPool {
  ended = false;

  constructor(readonly client: FakeClient) {}

  connect(): Promise<QueryableClient> {
    return Promise.resolve(this.client);
  }

  end(): Promise<void> {
    this.ended = true;
    return Promise.resolve();
  }
}

function pgError(code: string, message = 'boom'): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function build(
  responder: (text: string) => ScriptedResponse,
  options?: { maxRows?: number; statementTimeoutMs?: number },
): { db: ReadOnlyDb; pool: FakePool; client: FakeClient } {
  const client = new FakeClient(responder);
  const pool = new FakePool(client);
  const db = new ReadOnlyDb(pool, {
    statementTimeoutMs: options?.statementTimeoutMs ?? 5000,
    maxRows: options?.maxRows ?? 500,
  });
  return { db, pool, client };
}

const selectOnly = (text: string): ScriptedResponse =>
  text.startsWith('select id') ? { rows: [{ id: 1 }] } : {};

describe('ReadOnlyDb', () => {
  it('wraps every query in a READ ONLY transaction and rolls it back', async () => {
    const { db, client } = build(selectOnly);

    await db.query('select id');

    const texts = client.statements.map((s) => s.text);
    expect(texts[0]).toBe('BEGIN READ ONLY');
    expect(texts.at(-1)).toBe('ROLLBACK');
    // Never COMMIT: nothing this server does is meant to persist.
    expect(texts).not.toContain('COMMIT');
  });

  it('binds the timeouts as parameters rather than interpolating them', async () => {
    const { db, client } = build(selectOnly, { statementTimeoutMs: 1234 });

    await db.query('select id');

    const statementTimeout = client.statements.find((s) =>
      s.text.includes("set_config('statement_timeout'"),
    );
    expect(statementTimeout).toBeDefined();
    expect(statementTimeout?.values).toEqual(['1234']);
    // `is_local => true` scopes it to this transaction.
    expect(statementTimeout?.text).toContain('true');

    const idleTimeout = client.statements.find((s) =>
      s.text.includes("set_config('idle_in_transaction_session_timeout'"),
    );
    expect(idleTimeout).toBeDefined();
  });

  it('caps returned rows and flags the truncation', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }));
    const { db } = build((text) => (text === 'select id' ? { rows } : {}), { maxRows: 3 });

    const result = await db.query<{ id: number }>('select id');

    expect(result.rows).toHaveLength(3);
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it('does not flag truncation when the result fits', async () => {
    const rows = [{ id: 1 }, { id: 2 }];
    const { db } = build((text) => (text === 'select id' ? { rows } : {}), { maxRows: 3 });

    const result = await db.query<{ id: number }>('select id');

    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(false);
  });

  it('honours a per-query row cap override', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }));
    const { db } = build((text) => (text === 'select id' ? { rows } : {}), { maxRows: 3 });

    const result = await db.query<{ id: number }>('select id', [], { maxRows: 9 });

    expect(result.rows).toHaveLength(9);
    expect(result.truncated).toBe(true);
  });

  it('releases the client and rolls back even when the query throws', async () => {
    const { db, client } = build((text) =>
      text === 'select boom' ? { throws: pgError('42601', 'syntax error') } : {},
    );

    await expect(db.query('select boom')).rejects.toThrow(/syntax error/);

    expect(client.released).toBe(true);
    expect(client.statements.map((s) => s.text)).toContain('ROLLBACK');
  });

  it('maps a statement timeout to QueryTimeoutError', async () => {
    const { db } = build((text) =>
      text === 'select slow' ? { throws: pgError('57014') } : {},
    );

    await expect(db.query('select slow')).rejects.toBeInstanceOf(QueryTimeoutError);
  });

  it('maps a read-only rejection to WriteAttemptedError', async () => {
    const { db } = build((text) =>
      text === 'update x' ? { throws: pgError('25006') } : {},
    );

    await expect(db.query('update x')).rejects.toBeInstanceOf(WriteAttemptedError);
  });

  it('maps an undefined table to MissingRelationError', async () => {
    const { db } = build((text) =>
      text === 'select gone' ? { throws: pgError('42P01') } : {},
    );

    await expect(db.query('select gone')).rejects.toBeInstanceOf(MissingRelationError);
  });

  it('preserves SQLSTATE on the mapped error', async () => {
    const { db } = build((text) =>
      text === 'select slow' ? { throws: pgError('57014') } : {},
    );

    await expect(db.query('select slow')).rejects.toMatchObject({ code: '57014' });
  });

  it('surfaces the original error when ROLLBACK also fails', async () => {
    // A dead connection makes ROLLBACK throw too; the caller still needs the
    // error that actually explains the failure.
    const { db } = build((text) => {
      if (text === 'select boom') return { throws: pgError('08006', 'connection terminated') };
      if (text === 'ROLLBACK') return { throws: new Error('connection is gone') };
      return {};
    });

    await expect(db.query('select boom')).rejects.toThrow(/connection terminated/);
  });

  it('closes the underlying pool', async () => {
    const { db, pool } = build(selectOnly);

    await db.close();

    expect(pool.ended).toBe(true);
  });
});
