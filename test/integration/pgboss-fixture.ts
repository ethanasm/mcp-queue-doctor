/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- pg-boss is loaded through a computed specifier so several major versions can be installed side by side; TypeScript cannot type a dynamic import. */

/**
 * Shared setup for the suites that need a real pg-boss schema.
 *
 * Every integration suite must build the schema it reads. A suite that points
 * an adapter at a schema it did not install passes only where some earlier run
 * happened to leave one behind — which is exactly how the HTTP-transport suite
 * came to be green on a developer's long-lived database and red on CI's fresh
 * one from the day it landed.
 */

interface BossLike {
  start(): Promise<unknown>;
  stop(options?: { graceful?: boolean }): Promise<unknown>;
  on(event: string, listener: (err: unknown) => void): void;
  createQueue?(name: string): Promise<unknown>;
  schedule?(name: string, cron: string, data?: unknown, options?: unknown): Promise<unknown>;
  send?(name: string, data?: unknown): Promise<unknown>;
}

/** pg-boss moved from a default export to a named one; accept either. */
function resolveConstructor(mod: any): new (options: Record<string, unknown>) => BossLike {
  const candidate = typeof mod === 'function' ? mod : (mod.PgBoss ?? mod.default);
  if (typeof candidate !== 'function') {
    throw new Error('Could not find a pg-boss constructor on the imported module');
  }
  return candidate as new (options: Record<string, unknown>) => BossLike;
}

export interface InstallOptions {
  /** npm alias the pg-boss version is installed under (e.g. `pgboss12`). */
  readonly alias: string;
  /** Dedicated schema, so every version can coexist in one database. */
  readonly schema: string;
  readonly databaseUrl: string;
}

/**
 * Install pg-boss into its own schema and seed one queue, job and schedule.
 *
 * The schema is dropped first. CI gets a fresh Postgres per run, but a
 * developer's container is long-lived, so without this the fixtures stack up
 * and a second run reads a database the first one shaped.
 *
 * Returns the pg-boss version that was installed, which the version suite
 * quotes when a schema it has not been verified against turns up.
 */
export async function installPgBossSchema(options: InstallOptions): Promise<string> {
  const { Pool } = (await import('pg')).default;
  const setup = new Pool({ connectionString: options.databaseUrl });
  try {
    await setup.query(`drop schema if exists ${options.schema} cascade`);
  } finally {
    await setup.end();
  }

  // A computed specifier keeps TypeScript from trying to resolve the alias.
  const specifier: string = options.alias;
  const mod = await import(specifier);
  const PgBoss = resolveConstructor(mod);
  const pkg = await import(`${specifier}/package.json`, { with: { type: 'json' } });
  const version: string = pkg.default.version;

  const boss = new PgBoss({
    connectionString: options.databaseUrl,
    schema: options.schema,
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
