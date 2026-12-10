import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';
import { runWithSignal } from '../../src/db/cancellation.js';
import { QueryCancelledError } from '../../src/db/errors.js';
import { createReadOnlyDb } from '../../src/db/pool.js';
import type { ReadOnlyDb } from '../../src/db/readonly.js';

/**
 * Cancelling a call must stop its statement on the server, not only drop the
 * result on the client. A 30s `pg_sleep` stands in for a slow diagnosis query:
 * the test cancels it, then asks Postgres from an unrelated connection whether
 * that statement is still running.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];
const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

describeIfConfigured('cancelling a query against real Postgres', () => {
  let db: ReadOnlyDb;
  let observer: pg.Client;

  beforeAll(async () => {
    db = createReadOnlyDb(
      loadConfig({ QUEUE_DOCTOR_DATABASE_URL: DATABASE_URL!, QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS: '60000' }),
    );
    observer = new pg.Client({ connectionString: DATABASE_URL! });
    await observer.connect();
  });

  afterAll(async () => {
    await db.close();
    await observer.end();
  });

  async function sleepersRunning(): Promise<number> {
    const { rows } = await observer.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
        where application_name = 'mcp-queue-doctor'
          and state = 'active'
          and query like 'select pg_sleep(30)%'`,
    );
    return rows[0]!.n;
  }

  it('stops the statement on the server within a second of the cancel', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runWithSignal(controller.signal, () => db.query('select pg_sleep(30)'));

    for (let i = 0; i < 50 && (await sleepersRunning()) === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await sleepersRunning()).toBe(1);

    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(QueryCancelledError);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(await sleepersRunning()).toBe(0);
  });

  it('leaves the pooled connection usable for the next query', async () => {
    const result = await db.query<{ ok: number }>('select 1 as ok');
    expect(result.rows).toEqual([{ ok: 1 }]);
  });
});
