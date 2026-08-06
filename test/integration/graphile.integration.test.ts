/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- graphile-worker is a devDependency loaded dynamically so the suite skips cleanly when it is absent. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createReadOnlyDb } from '../../src/db/pool.js';
import type { ReadOnlyDb } from '../../src/db/readonly.js';
import { DEFAULT_THRESHOLDS } from '../../src/diagnose/types.js';
import { collectSnapshot, diagnose } from '../../src/diagnose/engine.js';
import { GraphileWorkerAdapter } from '../../src/graphile/adapter.js';

/**
 * The second backend, against a real graphile-worker.
 *
 * The interesting assertions are the negative ones. graphile deletes a job
 * when it succeeds, has no per-job expiry, no heartbeats, and keeps cron
 * expressions in a file rather than the database — so several rules cannot be
 * answered here at all. What this suite checks is that they stay *silent*
 * rather than reporting a zero that would read like a measurement.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];
const SCHEMA = 'graphile_worker';

const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

describeIfConfigured('graphile-worker (integration)', () => {
  const connections: ReadOnlyDb[] = [];
  let release: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    // CI gets a fresh Postgres per run, but a developer's container is
    // long-lived: without this the fixtures stack up and the counts below
    // become multiples of themselves on the second run. Start from nothing so
    // the suite is idempotent wherever it runs.
    const { Pool: SetupPool } = (await import('pg')).default;
    const setup = new SetupPool({ connectionString: DATABASE_URL });
    await setup.query(`drop schema if exists ${SCHEMA} cascade`);
    await setup.end();

    const { makeWorkerUtils } = (await import('graphile-worker')) as any;
    const utils = await makeWorkerUtils({ connectionString: DATABASE_URL });
    await utils.migrate();

    // Manufacture the states the rules key on. graphile has no API for
    // "pretend this failed 40 times", so the rows are shaped directly —
    // exactly as they would look after real failures.
    for (let i = 0; i < 40; i++) {
      await utils.addJob('it/storm', { i });
    }
    await utils.addJob('it/stuck', {});
    await utils.addJob('it/healthy', {});

    const { Pool } = (await import('pg')).default;
    const pool = new Pool({ connectionString: DATABASE_URL });
    await pool.query(`
      update ${SCHEMA}._private_jobs j
         set attempts = j.max_attempts,
             last_error = 'HTTP 429 Too Many Requests from api.example.com',
             updated_at = now() - (random() * interval '2 minutes')
       where j.task_id = (select id from ${SCHEMA}._private_tasks where identifier = 'it/storm')`);
    await pool.query(`
      update ${SCHEMA}._private_jobs j
         set locked_at = now() - interval '5 hours', locked_by = 'worker-1'
       where j.task_id = (select id from ${SCHEMA}._private_tasks where identifier = 'it/stuck')`);
    await pool.end();

    release = () => utils.release() as Promise<void>;
  }, 180_000);

  afterAll(async () => {
    await Promise.all(connections.map((db) => db.close()));
    if (release !== null) await release();
  });

  function adapter(schema = SCHEMA): GraphileWorkerAdapter {
    const db = createReadOnlyDb({
      backend: 'graphile',
      databaseUrl: DATABASE_URL!,
      schema,
      statementTimeoutMs: 20_000,
      maxRows: 1000,
      logLevel: 'silent',
      axiom: null,
      httpSql: null,
      thresholds: DEFAULT_THRESHOLDS,
      overriddenThresholds: [],
    });
    connections.push(db);
    return new GraphileWorkerAdapter(db, schema);
  }

  it('recognises a graphile-worker schema', async () => {
    const probe = await adapter().probeSchema();

    expect(probe.supported).toBe(true);
    expect(probe.backend).toBe('graphile-worker');
    expect(probe.schemaVersion).not.toBeNull();
  });

  it('declares the capabilities it genuinely lacks', async () => {
    const probe = await adapter().probeSchema();

    expect(probe.capabilities).toMatchObject({
      retainsFinishedJobs: false,
      jobExpiry: false,
      heartbeats: false,
      schedules: false,
      queueConfig: false,
      firingHistory: false,
    });
    expect(probe.limitations.join(' ')).toMatch(/deletes a job when it succeeds/);
  });

  it('refuses a schema that is not graphile-worker, and says what it found', async () => {
    const probe = await adapter('pgboss').probeSchema();

    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/does not look like graphile-worker/);
  });

  it('derives per-queue state without a state column', async () => {
    const queues = await adapter().queueOverview({
      windowSeconds: 86_400,
      stuckAfterSeconds: 3600,
    });
    const byName = new Map(queues.map((queue) => [queue.queue, queue]));

    expect(byName.get('it/storm')?.failedAllTime).toBe(40);
    expect(byName.get('it/stuck')?.active).toBe(1);
    expect(byName.get('it/stuck')?.stuckActive).toBe(1);
    expect(byName.get('it/healthy')?.created).toBe(1);
  });

  it('reads failures and their error text', async () => {
    const failures = await adapter().failedJobs({ windowSeconds: 86_400, limit: 100 });

    expect(failures.length).toBeGreaterThanOrEqual(40);
    expect(failures[0]?.errorMessage).toMatch(/429/);
  });

  it('finds a locked job that has been held too long', async () => {
    const stuck = await adapter().stuckJobs({ olderThanSeconds: 3600, limit: 10 });

    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.queue).toBe('it/stuck');
    expect(stuck[0]?.activeSeconds).toBeGreaterThan(3600);
    // No heartbeats exist here, so the field is null rather than invented.
    expect(stuck[0]?.heartbeatAgeSeconds).toBeNull();
  });

  it('returns no schedules, because the expressions are not in the database', async () => {
    await expect(adapter().schedules()).resolves.toEqual([]);
    await expect(adapter().duplicateFirings()).resolves.toEqual([]);
  });

  it('handles a job id that is not a number', async () => {
    await expect(adapter().jobDetail('not-a-number')).resolves.toBeNull();
  });

  describe('the rules run unchanged over a different backend', () => {
    it('still finds the retry storm', async () => {
      const snapshot = await collectSnapshot(adapter(), {
        windowSeconds: 86_400,
        stuckAfterSeconds: 3600,
      });
      const { findings } = diagnose(snapshot);
      const storm = findings.find((finding) => finding.rule === 'retry-storm');

      expect(storm?.queue).toBe('it/storm');
      expect(storm?.evidence['classifiedAs']).toBe('rate_limit');
    });

    it('still finds the stuck job', async () => {
      const snapshot = await collectSnapshot(adapter(), {
        windowSeconds: 86_400,
        stuckAfterSeconds: 3600,
      });
      const { findings } = diagnose(snapshot);

      expect(findings.some((finding) => finding.rule === 'stuck-jobs')).toBe(true);
    });

    it('stays silent on the rules this backend cannot answer', async () => {
      const snapshot = await collectSnapshot(adapter(), {
        windowSeconds: 86_400,
        stuckAfterSeconds: 3600,
      });
      const rules = new Set(diagnose(snapshot).findings.map((finding) => finding.rule));

      // Each of these needs data graphile does not keep. Firing anyway — or
      // reporting a zero — would be inventing an answer.
      expect(rules.has('expiry-overrun')).toBe(false);
      expect(rules.has('retention-window')).toBe(false);
      expect(rules.has('duplicate-registration')).toBe(false);
      expect(rules.has('dead-queue')).toBe(false);
    });
  });
});
