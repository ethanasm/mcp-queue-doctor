/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- pg-boss and graphile-worker are loaded dynamically so several versions can coexist and the suite skips cleanly when they are absent. */
import { randomUUID } from 'node:crypto';

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import { NullLogProvider } from '../../src/logs/types.js';
import type { QueueAdapter } from '../../src/queue/types.js';
import { buildServer } from '../../src/server.js';
import { loadWriteConfig } from '../../src/write/config.js';
import { createWriteDb, type WriteDb } from '../../src/write/db.js';
import { GRAPHILE_CANCEL_REASON, GraphileWriteBackend } from '../../src/write/graphile.js';
import { createWriteToolDeps } from '../../src/write/index.js';
import { buildPlan, executePlan, PlanDriftError } from '../../src/write/plan.js';
import { PgBossWriteBackend } from '../../src/write/pgboss.js';
import type { JobAction, SupportedCapability, WriteBackend, WritePlan } from '../../src/write/types.js';
import { installPgBossSchema } from './pgboss-fixture.js';

/**
 * The write tools against real queue software.
 *
 * Each test proves two things: the action does what it says (checked by
 * asking pg-boss or graphile-worker itself to fetch or run the job afterwards,
 * not just by reading a column), and nothing more (every other row in the
 * job table is byte-for-byte what it was before).
 *
 * Writes only ever go to a loopback database. The suite refuses anything else
 * outright rather than skipping, so a mis-set variable cannot point it at a
 * real queue.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];
const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

function assertLoopback(url: string): void {
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    throw new Error(
      `Refusing to run write integration tests against ${host}: QUEUE_DOCTOR_TEST_DATABASE_URL must be a loopback test database.`,
    );
  }
}

const TARGET = { host: 'localhost', port: '5432', database: 'test', user: 'test' };
const silent = createLogger('silent');

async function plan(
  backend: WriteBackend,
  db: WriteDb,
  action: JobAction,
  queue: string,
  jobIds: string[],
): Promise<WritePlan> {
  const caps = await backend.capabilities();
  const capability = caps[action];
  expect(capability.supported).toBe(true);
  return buildPlan({
    backend,
    capability: capability as SupportedCapability,
    reader: db.reader,
    target: TARGET,
    action,
    queue,
    jobIds,
  });
}

/** Every row of a table keyed by id, so "nothing else changed" is a plain equality check. */
async function snapshot(pool: pg.Pool, table: string): Promise<Map<string, unknown>> {
  const { rows } = await pool.query(`select id::text as _id, to_jsonb(t) as row from ${table} t`);
  return new Map(rows.map((row: { _id: string; row: unknown }) => [row._id, row.row]));
}

function expectUnchangedExcept(
  before: Map<string, unknown>,
  after: Map<string, unknown>,
  changed: readonly string[],
): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [id, row] of before) {
    if (changed.includes(id)) expect(after.get(id)).not.toEqual(row);
    else expect(after.get(id)).toEqual(row);
  }
}

function resolveBoss(mod: any): new (options: Record<string, unknown>) => any {
  const candidate = typeof mod === 'function' ? mod : (mod.PgBoss ?? mod.default);
  return candidate;
}

for (const alias of ['pgboss11', 'pgboss12'] as const) {
  describeIfConfigured(`write tools on ${alias} (integration)`, () => {
    const schema = `it_write_${alias}`;
    const table = `${schema}.job`;
    let pool: pg.Pool;
    let db: WriteDb;
    let backend: PgBossWriteBackend;
    let boss: any;

    async function send(queue: string): Promise<string> {
      return (await boss.send(queue, { n: randomUUID() })) as string;
    }

    async function setState(id: string, state: string): Promise<void> {
      const finished = ['failed', 'completed', 'cancelled'].includes(state);
      await pool.query(
        `update ${table}
            set state = $2::${schema}.job_state,
                started_on = case when $2 = 'created' then null else now() - interval '1 minute' end,
                completed_on = case when $3 then now() - interval '30 seconds' else null end,
                output = case when $2 = 'failed' then '{"message":"HTTP 503 from upstream"}'::jsonb else output end
          where id = $1::uuid`,
        [id, state, finished],
      );
    }

    beforeAll(async () => {
      assertLoopback(DATABASE_URL!);
      await installPgBossSchema({ alias, schema, databaseUrl: DATABASE_URL! });
      const PgBoss = resolveBoss(await import(alias));
      boss = new PgBoss({ connectionString: DATABASE_URL, schema, schedule: false, supervise: false });
      boss.on('error', () => {});
      await boss.start();
      for (const queue of ['it/w-retry', 'it/w-cancel', 'it/w-other', 'it/w-drift', 'it/w-mcp', 'it/w-mcp-mrtr']) {
        await boss.createQueue(queue);
      }
      pool = new pg.Pool({ connectionString: DATABASE_URL });
      db = createWriteDb({ databaseUrl: DATABASE_URL!, maxJobsPerCall: 50, tokenTtlSeconds: 300, target: TARGET }, {
        statementTimeoutMs: 10_000,
        maxRows: 1000,
      });
      backend = new PgBossWriteBackend(db.reader, schema);
    }, 300_000);

    afterAll(async () => {
      await boss?.stop({ graceful: false });
      await db?.close();
      await pool?.end();
    });

    it('declares retry and cancel supported, and pause unsupported', async () => {
      const caps = await backend.capabilities();
      expect(caps.retry.supported).toBe(true);
      expect(caps.cancel.supported).toBe(true);
      expect(caps.pause.supported).toBe(false);
      expect(caps.pause.reason).toMatch(/no queue-level pause/);
    });

    it('retry_job: failed jobs get exactly one more attempt, pg-boss fetches them, nothing else changes', async () => {
      const failedA = await send('it/w-retry');
      const failedB = await send('it/w-retry');
      const pending = await send('it/w-retry');
      const elsewhere = await send('it/w-other');
      await setState(failedA, 'failed');
      await setState(failedB, 'failed');
      await setState(elsewhere, 'failed');
      const missing = randomUUID();

      const preview = await plan(backend, db, 'retry', 'it/w-retry', [failedA, failedB, pending, elsewhere, missing]);
      expect(preview.willChange.map((job) => job.id).sort()).toEqual([failedA, failedB].sort());
      expect(preview.willSkip.map((job) => job.id).sort()).toEqual([pending, elsewhere].sort());
      expect(preview.notFound).toEqual([missing]);
      expect(preview.willChange[0]?.lastError).toBe('HTTP 503 from upstream');

      const limits = await pool.query(`select id::text, retry_limit from ${table} where id = any($1::uuid[])`, [
        [failedA, failedB],
      ]);
      const before = await snapshot(pool, table);
      const changed = await db.transact((sql) => executePlan(backend, sql, preview));
      const after = await snapshot(pool, table);

      expect(changed.sort()).toEqual([failedA, failedB].sort());
      expectUnchangedExcept(before, after, changed);

      const rows = await pool.query(
        `select id::text, state::text, retry_limit, completed_on from ${table} where id = any($1::uuid[])`,
        [[failedA, failedB]],
      );
      for (const row of rows.rows) {
        const was = limits.rows.find((r: { id: string }) => r.id === row.id).retry_limit;
        expect(row.state).toBe('retry');
        expect(row.retry_limit).toBe(was + 1);
        expect(row.completed_on).toBeNull();
      }

      // The proof that matters: pg-boss itself now hands these jobs to a worker.
      const fetched = await boss.fetch('it/w-retry', { batchSize: 10 });
      const fetchedIds = (fetched ?? []).map((job: { id: string }) => job.id);
      expect(fetchedIds).toEqual(expect.arrayContaining([failedA, failedB]));
      // The other queue's failed job was never touched and is not runnable.
      expect((await boss.fetch('it/w-other', { batchSize: 10 })) ?? []).toEqual([]);
    });

    it('cancel_job: pending and active jobs become cancelled, pg-boss will not run them, nothing else changes', async () => {
      const created = await send('it/w-cancel');
      const active = await send('it/w-cancel');
      const done = await send('it/w-cancel');
      const bystander = await send('it/w-cancel');
      await setState(active, 'active');
      await setState(done, 'completed');

      const preview = await plan(backend, db, 'cancel', 'it/w-cancel', [created, active, done]);
      expect(preview.willChange.map((job) => job.id).sort()).toEqual([created, active].sort());
      expect(preview.willSkip.map((job) => [job.id, job.reason])).toEqual([
        [done, "state is 'completed'; the job has already finished"],
      ]);
      expect(preview.warnings.join(' ')).toMatch(/1 of these jobs are active/);

      const before = await snapshot(pool, table);
      const changed = await db.transact((sql) => executePlan(backend, sql, preview));
      const after = await snapshot(pool, table);
      expectUnchangedExcept(before, after, changed);

      const rows = await pool.query(`select state::text, completed_on from ${table} where id = any($1::uuid[])`, [
        [created, active],
      ]);
      for (const row of rows.rows) {
        expect(row.state).toBe('cancelled');
        expect(row.completed_on).not.toBeNull();
      }
      const fetched = (await boss.fetch('it/w-cancel', { batchSize: 10 })) ?? [];
      expect(fetched.map((job: { id: string }) => job.id)).toEqual([bystander]);
    });

    it('aborts and writes nothing when a job moved between preview and execute', async () => {
      const id = await send('it/w-drift');
      await setState(id, 'failed');
      const preview = await plan(backend, db, 'retry', 'it/w-drift', [id]);

      // Someone else retried it in the meantime.
      await pool.query(`update ${table} set state = 'retry' where id = $1::uuid`, [id]);
      const before = await snapshot(pool, table);
      await expect(db.transact((sql) => executePlan(backend, sql, preview))).rejects.toBeInstanceOf(PlanDriftError);
      expect(await snapshot(pool, table)).toEqual(before);
    });

    async function mcp(
      options: { era: 'legacy' | 'modern'; confirm?: boolean },
    ): Promise<{ client: Client; close: () => Promise<void> }> {
      const config = loadConfig({ QUEUE_DOCTOR_DATABASE_URL: DATABASE_URL!, QUEUE_DOCTOR_SCHEMA: schema });
      const writeConfig = loadWriteConfig(
        { QUEUE_DOCTOR_WRITE_DATABASE_URL: DATABASE_URL! },
        ['--allow-writes'],
        config,
      )!;
      const writer = createWriteToolDeps(writeConfig, config, silent);
      const [a, b] = InMemoryTransport.createLinkedPair();
      const handle = serveStdio(
        ({ era }) =>
          buildServer({
            adapter: { name: 'unused' } as unknown as QueueAdapter,
            config,
            logger: silent,
            logProvider: new NullLogProvider(),
            writer,
            era,
          }),
        { transport: b },
      );
      const client = new Client(
        { name: 'it', version: '0' },
        {
          ...(options.confirm === undefined ? {} : { capabilities: { elicitation: { form: {} } } }),
          ...(options.era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
        },
      );
      if (options.confirm !== undefined) {
        const confirm = options.confirm;
        client.setRequestHandler('elicitation/create', () =>
          Promise.resolve({ action: 'accept' as const, content: { confirm } }),
        );
      }
      await client.connect(a);
      return {
        client,
        close: async () => {
          await client.close();
          await handle.close();
          await writer.db.close();
        },
      };
    }

    const parse = (r: any): any => JSON.parse(r.content[0].text);

    it('end to end over MCP (2025 client, token): preview changes nothing, the token executes it once', async () => {
      const id = await send('it/w-mcp');
      await setState(id, 'failed');
      const { client, close } = await mcp({ era: 'legacy' });

      const before = await snapshot(pool, table);
      const preview = parse(await client.callTool({ name: 'retry_job', arguments: { queue: 'it/w-mcp', jobIds: [id] } }));
      expect(preview.status).toBe('confirmation_required');
      expect(await snapshot(pool, table)).toEqual(before);

      const token = preview.confirmation.confirmationToken;
      const done = parse(
        await client.callTool({ name: 'retry_job', arguments: { queue: 'it/w-mcp', jobIds: [id], confirmationToken: token } }),
      );
      expect(done).toMatchObject({ status: 'executed', changed: [id] });
      expectUnchangedExcept(before, await snapshot(pool, table), [id]);

      const pause = parse(await client.callTool({ name: 'pause_queue', arguments: { queue: 'it/w-mcp' } }));
      expect(pause.status).toBe('unsupported');
      await close();
    });

    it('end to end over MCP (2026-07-28 client, elicitation round): a no changes nothing, a yes changes only that row', async () => {
      const id = await send('it/w-mcp-mrtr');
      await setState(id, 'failed');

      const no = await mcp({ era: 'modern', confirm: false });
      const before = await snapshot(pool, table);
      const declined = parse(await no.client.callTool({ name: 'retry_job', arguments: { queue: 'it/w-mcp-mrtr', jobIds: [id] } }));
      expect(declined.status).toBe('declined');
      expect(await snapshot(pool, table)).toEqual(before);
      await no.close();

      const yes = await mcp({ era: 'modern', confirm: true });
      const done = parse(await yes.client.callTool({ name: 'retry_job', arguments: { queue: 'it/w-mcp-mrtr', jobIds: [id] } }));
      expect(done).toMatchObject({ status: 'executed', changed: [id], confirmedVia: 'elicitation' });
      expectUnchangedExcept(before, await snapshot(pool, table), [id]);
      await yes.close();
    });
  });
}

describeIfConfigured('write tools on graphile-worker (integration)', () => {
  const schema = 'it_write_graphile';
  const jobsTable = `${schema}._private_jobs`;
  let pool: pg.Pool;
  let db: WriteDb;
  let backend: GraphileWriteBackend;
  let utils: any;

  async function add(task: string): Promise<string> {
    const job = await utils.addJob(task, { n: randomUUID() }, { maxAttempts: 3 });
    return String(job.id);
  }

  async function permanentlyFail(id: string): Promise<void> {
    await pool.query(
      `update ${jobsTable} set attempts = max_attempts, last_error = 'HTTP 503 from upstream' where id = $1::bigint`,
      [id],
    );
  }

  async function lock(id: string): Promise<void> {
    await pool.query(
      `update ${jobsTable} set locked_at = now(), locked_by = 'live-worker' where id = $1::bigint`,
      [id],
    );
  }

  beforeAll(async () => {
    assertLoopback(DATABASE_URL!);
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await pool.query(`drop schema if exists ${schema} cascade`);
    const { makeWorkerUtils } = (await import('graphile-worker')) as any;
    utils = await makeWorkerUtils({ connectionString: DATABASE_URL, schema });
    await utils.migrate();
    db = createWriteDb({ databaseUrl: DATABASE_URL!, maxJobsPerCall: 50, tokenTtlSeconds: 300, target: TARGET }, {
      statementTimeoutMs: 10_000,
      maxRows: 1000,
    });
    backend = new GraphileWriteBackend(db.reader, schema);
  }, 180_000);

  afterAll(async () => {
    await utils?.release();
    await db?.close();
    await pool?.end();
  });

  async function runAvailable(task: string): Promise<string[]> {
    const { runOnce } = (await import('graphile-worker')) as any;
    const ran: string[] = [];
    await runOnce({
      connectionString: DATABASE_URL,
      schema,
      concurrency: 1,
      noHandleSignals: true,
      taskList: {
        [task]: (_payload: unknown, helpers: any) => {
          ran.push(String(helpers.job.id));
          return Promise.resolve();
        },
      },
    });
    return ran;
  }

  it('declares retry supported, cancel as permanently-fail, and pause unsupported', async () => {
    const caps = await backend.capabilities();
    expect(caps.retry.supported).toBe(true);
    expect(caps.cancel.supported && caps.cancel.effect).toMatch(/no cancelled state/);
    expect(caps.pause.supported).toBe(false);
  });

  it('retry_job: one more attempt via reschedule_jobs, graphile runs it, held and other jobs untouched', async () => {
    const failedA = await add('it/g-retry');
    const failedB = await add('it/g-retry');
    const failedHeld = await add('it/g-retry');
    const stillFailed = await add('it/g-retry');
    await permanentlyFail(failedA);
    await permanentlyFail(failedB);
    await permanentlyFail(failedHeld);
    await lock(failedHeld);
    await permanentlyFail(stillFailed);

    const preview = await plan(backend, db, 'retry', 'it/g-retry', [failedA, failedB, failedHeld]);
    expect(preview.willChange.map((job) => job.id).sort()).toEqual([failedA, failedB].sort());
    expect(preview.willSkip[0]?.id).toBe(failedHeld);
    expect(preview.willSkip[0]?.reason).toMatch(/locked by a worker/);

    const before = await snapshot(pool, jobsTable);
    const changed = await db.transact((sql) => executePlan(backend, sql, preview));
    const after = await snapshot(pool, jobsTable);
    expect(changed.sort()).toEqual([failedA, failedB].sort());
    expectUnchangedExcept(before, after, changed);

    const rows = await pool.query(
      `select attempts, max_attempts, run_at <= now() as due from ${jobsTable} where id = any($1::bigint[])`,
      [[failedA, failedB]],
    );
    for (const row of rows.rows) {
      expect(row.attempts).toBe(row.max_attempts - 1);
      expect(row.due).toBe(true);
    }

    // graphile-worker itself now runs exactly the retried jobs.
    const ran = await runAvailable('it/g-retry');
    expect(ran.sort()).toEqual([failedA, failedB].sort());
  });

  it('cancel_job: pending jobs are marked permanently failed with a reason and never run', async () => {
    const pendingA = await add('it/g-cancel');
    const pendingB = await add('it/g-cancel');
    const held = await add('it/g-cancel');
    const bystander = await add('it/g-cancel');
    await lock(held);

    const preview = await plan(backend, db, 'cancel', 'it/g-cancel', [pendingA, pendingB, held]);
    expect(preview.willChange.map((job) => job.id).sort()).toEqual([pendingA, pendingB].sort());
    expect(preview.warnings.join(' ')).toMatch(/permanently failed, not cancelled/);

    const before = await snapshot(pool, jobsTable);
    const changed = await db.transact((sql) => executePlan(backend, sql, preview));
    expectUnchangedExcept(before, await snapshot(pool, jobsTable), changed);

    const rows = await pool.query(
      `select attempts, max_attempts, last_error from ${jobsTable} where id = any($1::bigint[])`,
      [[pendingA, pendingB]],
    );
    for (const row of rows.rows) {
      expect(row.attempts).toBe(row.max_attempts);
      expect(row.last_error).toBe(GRAPHILE_CANCEL_REASON);
    }
    expect(await runAvailable('it/g-cancel')).toEqual([bystander]);
  });

  it('aborts and writes nothing when a worker locks the job after the preview', async () => {
    const id = await add('it/g-drift');
    await permanentlyFail(id);
    const preview = await plan(backend, db, 'retry', 'it/g-drift', [id]);
    await lock(id);
    const before = await snapshot(pool, jobsTable);
    await expect(db.transact((sql) => executePlan(backend, sql, preview))).rejects.toBeInstanceOf(PlanDriftError);
    expect(await snapshot(pool, jobsTable)).toEqual(before);
  });
});
