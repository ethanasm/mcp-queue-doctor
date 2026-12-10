import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createReadOnlyDb } from '../../src/db/pool.js';
import type { ReadOnlyDb } from '../../src/db/readonly.js';
import { collectSnapshot, DEFAULT_COLLECT_OPTIONS, diagnose } from '../../src/diagnose/engine.js';
import { DEFAULT_THRESHOLDS } from '../../src/diagnose/types.js';
import { PgBossAdapter } from '../../src/pgboss/adapter.js';
import { installPgBossSchema } from './pgboss-fixture.js';

/**
 * One queue's storm must not hide another queue's problem.
 *
 * expiry-overrun reads a sample of recent failed jobs. It used to be the newest
 * 200 across all queues, so a storm of 250 failures elsewhere pushed a queue's
 * expiry kills out of the sample and the rule said nothing about them. Found by
 * planting a second storm in the demo: the album-sync finding vanished.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];
const SCHEMA = 'qd_it_sample';
const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

describeIfConfigured('failed-job sampling under a storm', () => {
  let db: ReadOnlyDb;

  beforeAll(async () => {
    await installPgBossSchema({ alias: 'pgboss12', schema: SCHEMA, databaseUrl: DATABASE_URL! });

    const specifier: string = 'pgboss12';
    const mod = (await import(specifier)) as { PgBoss?: unknown; default?: unknown };
    const PgBoss = (mod.PgBoss ?? mod.default) as new (options: Record<string, unknown>) => {
      start(): Promise<unknown>;
      stop(options: { graceful: boolean }): Promise<void>;
      createQueue(name: string): Promise<void>;
      on(event: string, fn: () => void): void;
    };
    const boss = new PgBoss({ connectionString: DATABASE_URL!, schema: SCHEMA, schedule: false, supervise: false });
    boss.on('error', () => {});
    await boss.start();
    await boss.createQueue('it/storm');
    await boss.createQueue('it/slow');
    await boss.stop({ graceful: false });

    const client = new pg.Client({ connectionString: DATABASE_URL! });
    await client.connect();
    try {
      await client.query(`update ${SCHEMA}.queue set expire_seconds = 60 where name = 'it/slow'`);
      // Five kills at the 60s expiry, six hours ago.
      await client.query(
        `insert into ${SCHEMA}.job (id, name, state, created_on, started_on, completed_on, retry_count, expire_seconds, output)
         select gen_random_uuid(), 'it/slow', 'failed',
                now() - interval '6 hours' - (g || ' minutes')::interval - interval '1 second',
                now() - interval '6 hours' - (g || ' minutes')::interval,
                now() - interval '6 hours' - (g || ' minutes')::interval + interval '59 seconds',
                2, 60, '{"message":"job expired"}'::jsonb
           from generate_series(1, 5) g`,
      );
      // 250 newer failures in another queue: more than the old shared cap of 200.
      await client.query(
        `insert into ${SCHEMA}.job (id, name, state, created_on, started_on, completed_on, retry_count, output)
         select gen_random_uuid(), 'it/storm', 'failed',
                now() - interval '1 hour' + (g || ' seconds')::interval - interval '2 seconds',
                now() - interval '1 hour' + (g || ' seconds')::interval - interval '1 second',
                now() - interval '1 hour' + (g || ' seconds')::interval,
                2, '{"message":"HTTP 503 Service Unavailable"}'::jsonb
           from generate_series(1, 250) g`,
      );
    } finally {
      await client.end();
    }

    db = createReadOnlyDb({
      databaseUrl: DATABASE_URL!,
      schema: SCHEMA,
      statementTimeoutMs: 20_000,
      maxRows: 1000,
      logLevel: 'silent',
      axiom: null,
      httpSql: null,
      thresholds: DEFAULT_THRESHOLDS,
      overriddenThresholds: [],
      backend: 'pgboss' as const,
    });
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  });

  it('still samples the quiet queue', async () => {
    const snapshot = await collectSnapshot(new PgBossAdapter(db, SCHEMA), DEFAULT_COLLECT_OPTIONS);
    const slow = snapshot.recentFailedJobs.filter((job) => job.queue === 'it/slow');
    const storm = snapshot.recentFailedJobs.filter((job) => job.queue === 'it/storm');
    expect(slow).toHaveLength(5);
    // Each queue is capped on its own, not crowded by the other.
    expect(storm).toHaveLength(200);
  });

  it('reports the expiry overrun alongside the storm', async () => {
    const snapshot = await collectSnapshot(new PgBossAdapter(db, SCHEMA), DEFAULT_COLLECT_OPTIONS);
    const findings = diagnose(snapshot).findings.map((f) => `${f.rule} ${f.queue}`);
    expect(findings).toContain('expiry-overrun it/slow');
    expect(findings).toContain('retry-storm it/storm');
  });
});
