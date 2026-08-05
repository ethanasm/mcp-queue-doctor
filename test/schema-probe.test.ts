import { describe, expect, it } from 'vitest';

import { ReadOnlyDb, type ClientPool, type QueryableClient } from '../src/db/readonly.js';
import { decideSupport, PgBossAdapter } from '../src/pgboss/schema-probe.js';

interface SchemaFixture {
  tables: string[];
  jobColumns?: string[];
  version?: number | null;
}

/**
 * Drive the adapter against a scripted schema shape. Each fixture below is a
 * pg-boss installation someone will really point this at — including the
 * pre-v10 two-table layout that broke the production health check this server
 * is extracted from.
 */
function adapterFor(fixture: SchemaFixture, schema = 'pgboss'): PgBossAdapter {
  const client: QueryableClient = {
    query(text: string): Promise<{ rows: unknown[] }> {
      if (text.includes('information_schema.tables')) {
        return Promise.resolve({ rows: fixture.tables.map((t) => ({ table_name: t })) });
      }
      if (text.includes('information_schema.columns')) {
        const columns = fixture.jobColumns ?? ['name', 'state', 'created_on', 'completed_on'];
        return Promise.resolve({ rows: columns.map((c) => ({ column_name: c })) });
      }
      if (text.includes('.version') || text.includes('"version"')) {
        const version = fixture.version ?? 25;
        return Promise.resolve({ rows: version === null ? [] : [{ version }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {
      /* no-op */
    },
  };

  const pool: ClientPool = {
    connect: () => Promise.resolve(client),
    end: () => Promise.resolve(),
  };

  return new PgBossAdapter(new ReadOnlyDb(pool, { statementTimeoutMs: 5000, maxRows: 500 }), schema);
}

const V12_TABLES = ['archive_backup_unused', 'job', 'queue', 'schedule', 'subscription', 'version'];

describe('PgBossAdapter.probeSchema', () => {
  it('accepts a v10+ single-table schema', async () => {
    const probe = await adapterFor({ tables: ['job', 'queue', 'schedule', 'version'] }).probeSchema();

    expect(probe.supported).toBe(true);
    expect(probe.hasJobTable).toBe(true);
    expect(probe.hasScheduleTable).toBe(true);
    expect(probe.hasArchiveTable).toBe(false);
    expect(probe.missingJobColumns).toEqual([]);
    expect(probe.limitations).toEqual([]);
    expect(probe.schemaVersion).toBe(25);
  });

  it('does not mistake a table merely containing "archive" for the archive table', async () => {
    const probe = await adapterFor({ tables: V12_TABLES }).probeSchema();

    expect(probe.hasArchiveTable).toBe(false);
    expect(probe.supported).toBe(true);
  });

  it('rejects the pre-v10 two-table schema', async () => {
    const probe = await adapterFor({
      tables: ['archive', 'job', 'schedule', 'version'],
    }).probeSchema();

    expect(probe.supported).toBe(false);
    expect(probe.hasArchiveTable).toBe(true);
    expect(probe.reason).toMatch(/removed in v10/);
  });

  it('rejects a schema with no job table', async () => {
    const probe = await adapterFor({ tables: ['flyway_history'] }).probeSchema();

    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/does not look like a pg-boss installation/);
  });

  it('rejects an empty or invisible schema and points at the likely cause', async () => {
    const probe = await adapterFor({ tables: [] }).probeSchema();

    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/empty or not visible/);
    expect(probe.reason).toMatch(/QUEUE_DOCTOR_SCHEMA/);
  });

  it('rejects a job table missing columns the rules read', async () => {
    const probe = await adapterFor({
      tables: ['job', 'version'],
      jobColumns: ['name', 'state'],
    }).probeSchema();

    expect(probe.supported).toBe(false);
    expect(probe.missingJobColumns).toEqual(['created_on', 'completed_on']);
    expect(probe.reason).toMatch(/missing expected column/);
  });

  it('supports a schema without a schedule table but records the limitation', async () => {
    const probe = await adapterFor({ tables: ['job', 'queue', 'version'] }).probeSchema();

    expect(probe.supported).toBe(true);
    expect(probe.hasScheduleTable).toBe(false);
    expect(probe.limitations).toHaveLength(1);
    expect(probe.limitations[0]).toMatch(/cron expectations cannot be derived automatically/);
  });

  it('reports a null version when the version table is absent', async () => {
    const probe = await adapterFor({ tables: ['job', 'schedule'] }).probeSchema();

    expect(probe.schemaVersion).toBeNull();
    expect(probe.supported).toBe(true);
  });

  it('reports the schema it inspected', async () => {
    const probe = await adapterFor({ tables: ['job', 'schedule', 'version'] }, 'jobs_v2').probeSchema();

    expect(probe.schema).toBe('jobs_v2');
  });
});

describe('decideSupport', () => {
  const base = {
    schema: 'pgboss',
    tableCount: 4,
    hasJobTable: true,
    hasArchiveTable: false,
    missingJobColumns: [] as string[],
  };

  it('always explains itself, including on success', () => {
    const verdict = decideSupport(base);

    expect(verdict.supported).toBe(true);
    expect(verdict.reason.length).toBeGreaterThan(0);
  });

  it('checks for the archive table before the column shape', () => {
    // A pre-v10 schema also has a differently-shaped job table; the archive
    // signal is the more actionable one, so it must win.
    const verdict = decideSupport({
      ...base,
      hasArchiveTable: true,
      missingJobColumns: ['completed_on'],
    });

    expect(verdict.reason).toMatch(/removed in v10/);
  });
});
