/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- pg-boss is loaded through a computed specifier so several major versions can be installed side by side; TypeScript cannot type a dynamic import. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgBossAdapter } from '../../src/pgboss/adapter.js';
import { DIALECTS } from '../../src/pgboss/dialect.js';
import { createReadOnlyDb } from '../../src/db/pool.js';
import type { ReadOnlyDb } from '../../src/db/readonly.js';
import { DEFAULT_THRESHOLDS } from '../../src/diagnose/types.js';
import { collectSnapshot, diagnose } from '../../src/diagnose/engine.js';

/**
 * The claim these tests exist to keep honest.
 *
 * Every other test in this repo runs against fixtures, which means they agree
 * with whatever the dialect says — including when the dialect is wrong. This
 * suite boots real pg-boss, several major versions of it, and checks what the
 * database actually looks like.
 *
 * It has already earned its place: the dialect originally claimed a v10 floor
 * on the belief that v10 removed the `archive` table. Running v10 showed the
 * archive table still there and expiry still an interval, so the real floor is
 * v11 and v10 had been matching no dialect at all.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];

interface BossLike {
  start(): Promise<unknown>;
  stop(options?: { graceful?: boolean }): Promise<unknown>;
  on(event: string, listener: (err: unknown) => void): void;
  createQueue?(name: string): Promise<unknown>;
  schedule?(name: string, cron: string, data?: unknown, options?: unknown): Promise<unknown>;
  send?(name: string, data?: unknown): Promise<unknown>;
}

interface VersionUnderTest {
  /** npm alias the version is installed under. */
  readonly alias: string;
  /** Dedicated schema, so every version can coexist in one database. */
  readonly schema: string;
  /** Dialect this layout is expected to resolve to. */
  readonly expectedDialect: string;
  readonly expectedSupported: boolean;
}

const VERSIONS: readonly VersionUnderTest[] = [
  { alias: 'pgboss10', schema: 'qd_it_v10', expectedDialect: 'pgboss-v10', expectedSupported: false },
  { alias: 'pgboss11', schema: 'qd_it_v11', expectedDialect: 'pgboss-v11plus', expectedSupported: true },
  { alias: 'pgboss12', schema: 'qd_it_v12', expectedDialect: 'pgboss-v11plus', expectedSupported: true },
];

/** pg-boss moved from a default export to a named one; accept either. */
function resolveConstructor(mod: any): new (options: Record<string, unknown>) => BossLike {
  const candidate = typeof mod === 'function' ? mod : (mod.PgBoss ?? mod.default);
  if (typeof candidate !== 'function') {
    throw new Error('Could not find a pg-boss constructor on the imported module');
  }
  return candidate as new (options: Record<string, unknown>) => BossLike;
}

async function installSchema(alias: string, schema: string): Promise<string> {
  // A computed specifier keeps TypeScript from trying to resolve the alias.
  const specifier: string = alias;
  const mod = await import(specifier);
  const PgBoss = resolveConstructor(mod);
  const pkg = await import(`${specifier}/package.json`, { with: { type: 'json' } });
  const version: string = pkg.default.version;

  const boss = new PgBoss({
    connectionString: DATABASE_URL,
    schema,
    // Migrations only; nothing here needs a running scheduler or supervisor.
    schedule: false,
    supervise: false,
  });
  boss.on('error', () => {
    /* migration-time noise is not the subject of these tests */
  });
  await boss.start();
  if (typeof boss.createQueue === 'function') {
    await boss.createQueue('it/alpha');
  }
  if (typeof boss.send === 'function') {
    await boss.send('it/alpha', { hello: 'world' });
  }
  if (typeof boss.schedule === 'function') {
    await boss.schedule('it/alpha', '0 3 * * *', {}, { tz: 'UTC' });
  }
  await boss.stop({ graceful: false });
  return version;
}

const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

describeIfConfigured('pg-boss versions (integration)', () => {
  const installed = new Map<string, string>();
  const connections: ReadOnlyDb[] = [];

  beforeAll(async () => {
    for (const version of VERSIONS) {
      installed.set(version.alias, await installSchema(version.alias, version.schema));
    }
  }, 180_000);

  afterAll(async () => {
    await Promise.all(connections.map((db) => db.close()));
  });

  function adapterFor(schema: string): PgBossAdapter {
    const db = createReadOnlyDb({
      databaseUrl: DATABASE_URL!,
      schema,
      statementTimeoutMs: 20_000,
      maxRows: 1000,
      logLevel: 'silent',
      axiom: null,
      httpSql: null,
      thresholds: DEFAULT_THRESHOLDS,
      overriddenThresholds: [],
      backend: 'pgboss' as const,
    });
    connections.push(db);
    return new PgBossAdapter(db, schema);
  }

  for (const version of VERSIONS) {
    describe(`${version.alias}`, () => {
      it(`resolves to ${version.expectedDialect}`, async () => {
        const probe = await adapterFor(version.schema).probeSchema();

        expect(probe.dialect?.id).toBe(version.expectedDialect);
        expect(probe.supported).toBe(version.expectedSupported);
      });

      /**
       * The self-checking assertion. If pg-boss ships a schema change, the
       * observed version stops matching anything the dialect claims to have
       * been verified against, and CI says so — rather than the tool quietly
       * running unverified SQL against a layout nobody looked at.
       */
      it('reports a schema version the dialect has been verified against', async () => {
        const probe = await adapterFor(version.schema).probeSchema();
        const dialect = DIALECTS.find((d) => d.id === probe.dialect?.id);

        expect(dialect).toBeDefined();
        expect(probe.schemaVersion).not.toBeNull();

        const verified = dialect?.verifiedAgainst.map((entry) => entry.schemaVersion) ?? [];
        expect(
          verified,
          `pg-boss ${installed.get(version.alias) ?? '?'} reports schema version ` +
            `${probe.schemaVersion}, which is not in ${probe.dialect?.id}'s verifiedAgainst list ` +
            `[${verified.join(', ')}]. Check whether the schema changed, then record the new ` +
            'version in src/pgboss/dialect.ts.',
        ).toContain(probe.schemaVersion);
      });
    });
  }

  describe('unsupported layouts', () => {
    it('refuses v10 with a reason naming the archive table', async () => {
      const probe = await adapterFor('qd_it_v10').probeSchema();

      expect(probe.supported).toBe(false);
      expect(probe.reason).toMatch(/archive/i);
    });

    it('refuses to run a query against an unsupported layout', async () => {
      const adapter = adapterFor('qd_it_v10');

      await expect(
        adapter.queueOverview({ windowSeconds: 3600, stuckAfterSeconds: 3600 }),
      ).rejects.toThrow(/archive/i);
    });
  });

  describe('supported layouts answer every query', () => {
    for (const version of VERSIONS.filter((v) => v.expectedSupported)) {
      it(`${version.alias}: every adapter method executes`, async () => {
        const adapter = adapterFor(version.schema);

        // The point is that the generated SQL is valid against this specific
        // layout — a column that does not exist fails here, not in production.
        await expect(
          adapter.queueOverview({ windowSeconds: 86_400, stuckAfterSeconds: 7200 }),
        ).resolves.toBeInstanceOf(Array);
        await expect(adapter.queueConfigs()).resolves.toBeInstanceOf(Array);
        await expect(
          adapter.failedJobs({ windowSeconds: 86_400, limit: 10 }),
        ).resolves.toBeInstanceOf(Array);
        await expect(adapter.failureBreakdown(86_400)).resolves.toBeInstanceOf(Array);
        await expect(
          adapter.stuckJobs({ olderThanSeconds: 0, limit: 10 }),
        ).resolves.toBeInstanceOf(Array);
        await expect(adapter.schedules()).resolves.toBeInstanceOf(Array);
        await expect(adapter.jobDetail('not-a-uuid')).resolves.toBeNull();
        await expect(adapter.now()).resolves.toBeInstanceOf(Date);
      });

      it(`${version.alias}: a full diagnosis runs end to end`, async () => {
        const adapter = adapterFor(version.schema);
        const snapshot = await collectSnapshot(adapter, {
          windowSeconds: 86_400,
          stuckAfterSeconds: 7200,
          scheduleGraceSeconds: 900,
        });
        const result = diagnose(snapshot);

        expect(snapshot.probe.supported).toBe(true);
        expect(result.summary.headline.length).toBeGreaterThan(0);
        expect(Array.isArray(result.findings)).toBe(true);
      });
    }
  });

  describe('feature detection reflects the real schema', () => {
    it('v11 has no heartbeat columns and says so', async () => {
      const probe = await adapterFor('qd_it_v11').probeSchema();

      expect(probe.features).not.toContain('heartbeatOn');
      expect(probe.limitations.join(' ')).toMatch(/heartbeat/i);
    });

    it('v12 has heartbeat columns and reports no such limitation', async () => {
      const probe = await adapterFor('qd_it_v12').probeSchema();

      expect(probe.features).toContain('heartbeatOn');
      expect(probe.limitations.join(' ')).not.toMatch(/heartbeat/i);
    });

    it('both supported versions expose expire_seconds', async () => {
      for (const schema of ['qd_it_v11', 'qd_it_v12']) {
        const probe = await adapterFor(schema).probeSchema();
        expect(probe.features).toContain('expireSeconds');
      }
    });
  });

  describe('read-only enforcement against a real database', () => {
    it('rejects a write even when one is issued directly', async () => {
      const db = createReadOnlyDb({
        databaseUrl: DATABASE_URL!,
        schema: 'qd_it_v12',
        statementTimeoutMs: 5000,
        maxRows: 10,
        logLevel: 'silent',
      axiom: null,
      httpSql: null,
      thresholds: DEFAULT_THRESHOLDS,
      overriddenThresholds: [],
      backend: 'pgboss' as const,
      });
      connections.push(db);

      // The guarantee is enforced by Postgres, not by this codebase avoiding
      // the word UPDATE — so prove it by actually attempting one.
      await expect(
        db.query('update qd_it_v12.job set name = $1 where false', ['nope']),
      ).rejects.toThrow(/read-only|read only/i);
    });

    it('applies the statement timeout', async () => {
      const db = createReadOnlyDb({
        databaseUrl: DATABASE_URL!,
        schema: 'qd_it_v12',
        statementTimeoutMs: 250,
        maxRows: 10,
        logLevel: 'silent',
      axiom: null,
      httpSql: null,
      thresholds: DEFAULT_THRESHOLDS,
      overriddenThresholds: [],
      backend: 'pgboss' as const,
      });
      connections.push(db);

      await expect(db.query('select pg_sleep(5)')).rejects.toThrow(/statement_timeout|timeout/i);
    });
  });
});
