import { describe, expect, it } from 'vitest';

import { ReadOnlyDb, type ClientPool, type QueryableClient } from '../src/db/readonly.js';
import { probeSchema } from '../src/pgboss/probe.js';

interface Fixture {
  tables: string[];
  jobColumns?: string[];
  version?: number | null;
}

const MODERN_JOB_COLUMNS = [
  'id', 'name', 'state', 'created_on', 'started_on', 'completed_on', 'keep_until',
  'retry_count', 'retry_limit', 'expire_seconds', 'heartbeat_on', 'heartbeat_seconds',
  'output', 'data', 'policy', 'dead_letter', 'start_after', 'singleton_key', 'priority',
];

function dbFor(fixture: Fixture): ReadOnlyDb {
  const client: QueryableClient = {
    query(text: string): Promise<{ rows: unknown[] }> {
      if (text.includes('information_schema.tables')) {
        return Promise.resolve({ rows: fixture.tables.map((t) => ({ table_name: t })) });
      }
      if (text.includes('information_schema.columns')) {
        const columns = fixture.jobColumns ?? MODERN_JOB_COLUMNS;
        return Promise.resolve({ rows: columns.map((c) => ({ column_name: c })) });
      }
      if (text.includes('"version"')) {
        const version = fixture.version === undefined ? 37 : fixture.version;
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
  return new ReadOnlyDb(pool, { statementTimeoutMs: 5000, maxRows: 500 });
}

const MODERN_TABLES = ['job', 'job_common', 'queue', 'schedule', 'subscription', 'version'];

describe('probeSchema', () => {
  it('accepts a verified pg-boss 12 schema with no limitations', async () => {
    const { probe, refs } = await probeSchema(dbFor({ tables: MODERN_TABLES }), 'pgboss');

    expect(probe.supported).toBe(true);
    expect(probe.dialect?.id).toBe('pgboss-v10plus');
    expect(probe.dialect?.versionVerified).toBe(true);
    expect(probe.schemaVersion).toBe(37);
    expect(probe.limitations).toEqual([]);
    expect(refs).not.toBeNull();
  });

  it('still works on an unverified newer schema, and says the version is ahead', async () => {
    const { probe, refs } = await probeSchema(
      dbFor({ tables: MODERN_TABLES, version: 99 }),
      'pgboss',
    );

    expect(probe.supported).toBe(true);
    expect(refs).not.toBeNull();
    expect(probe.dialect?.versionVerified).toBe(false);
    expect(probe.limitations.join(' ')).toMatch(/newer than the highest verified/);
  });

  it('refuses the pre-v10 layout with a specific reason', async () => {
    const { probe, refs } = await probeSchema(
      dbFor({
        tables: ['archive', 'job', 'schedule', 'version'],
        jobColumns: ['id', 'name', 'state', 'createdon', 'completedon', 'startedon'],
      }),
      'pgboss',
    );

    expect(probe.supported).toBe(false);
    expect(probe.dialect?.id).toBe('pgboss-v9');
    expect(probe.reason).toMatch(/does not support/);
    expect(refs).toBeNull();
  });

  it('reports an empty schema as a permissions or configuration problem', async () => {
    const { probe } = await probeSchema(dbFor({ tables: [] }), 'pgboss');

    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/empty or not visible/);
    expect(probe.reason).toMatch(/QUEUE_DOCTOR_SCHEMA/);
  });

  it('says what it tried when nothing matches', async () => {
    const { probe } = await probeSchema(
      dbFor({ tables: ['job', 'version'], jobColumns: ['id', 'payload', 'status'] }),
      'pgboss',
    );

    expect(probe.supported).toBe(false);
    expect(probe.reason).toMatch(/matches no known pg-boss layout/);
    expect(probe.reason).toMatch(/dialect\.ts/);
  });

  it('names the missing tables when the schema is not pg-boss at all', async () => {
    const { probe } = await probeSchema(dbFor({ tables: ['users', 'orders'] }), 'pgboss');

    expect(probe.reason).toMatch(/no "job" table/);
    expect(probe.reason).toMatch(/users, orders/);
  });

  it('records reduced capability when the schedule table is absent', async () => {
    const { probe } = await probeSchema(
      dbFor({ tables: ['job', 'queue', 'version'] }),
      'pgboss',
    );

    expect(probe.supported).toBe(true);
    expect(probe.hasScheduleTable).toBe(false);
    expect(probe.limitations.join(' ')).toMatch(/missed-schedule detection is unavailable/);
  });

  it('records reduced capability when heartbeats are unavailable', async () => {
    const { probe } = await probeSchema(
      dbFor({
        tables: MODERN_TABLES,
        jobColumns: MODERN_JOB_COLUMNS.filter((c) => c !== 'heartbeat_on'),
      }),
      'pgboss',
    );

    expect(probe.supported).toBe(true);
    expect(probe.limitations.join(' ')).toMatch(/stuck job can only be detected by age/);
  });

  it('handles a missing version table without failing the probe', async () => {
    const { probe } = await probeSchema(
      dbFor({ tables: ['job', 'queue', 'schedule'] }),
      'pgboss',
    );

    expect(probe.schemaVersion).toBeNull();
    expect(probe.supported).toBe(true);
    expect(probe.limitations.join(' ')).toMatch(/matched on table shape alone/);
  });
});
