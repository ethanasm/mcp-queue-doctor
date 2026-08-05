import { describe, expect, it } from 'vitest';

import {
  DIALECTS,
  PGBOSS_LEGACY,
  PGBOSS_MODERN,
  highestVerifiedVersion,
  isInternalQueue,
  isVerifiedVersion,
  selectDialect,
} from '../src/pgboss/dialect.js';
import { SchemaRefs, UnsupportedColumnError } from '../src/pgboss/sql.js';

/**
 * The real pg-boss 12.27.0 (schema version 37) shape, read from
 * information_schema on a live instance. Any change here should reflect a
 * change actually observed in pg-boss, not a guess.
 */
const V12_RELATIONS = [
  'bam',
  'job',
  'job_common',
  'job_dependency',
  'queue',
  'queue_stats',
  'schedule',
  'subscription',
  'version',
  'warning',
];

const V12_JOB_COLUMNS = [
  'id', 'name', 'priority', 'data', 'state', 'retry_limit', 'retry_count', 'retry_delay',
  'retry_backoff', 'retry_delay_max', 'expire_seconds', 'deletion_seconds', 'singleton_key',
  'singleton_on', 'group_id', 'group_tier', 'start_after', 'created_on', 'started_on',
  'completed_on', 'keep_until', 'output', 'dead_letter', 'policy', 'heartbeat_on',
  'heartbeat_seconds', 'blocked', 'blocking', 'pending_dependencies', 'source_name',
  'source_id', 'source_created_on', 'source_retry_count',
];

const V9_RELATIONS = ['archive', 'job', 'schedule', 'subscription', 'version'];
const V9_JOB_COLUMNS = [
  'id', 'name', 'priority', 'data', 'state', 'retrylimit', 'retrycount', 'startafter',
  'startedon', 'singletonkey', 'expirein', 'createdon', 'completedon', 'keepuntil', 'output',
];

function observed(relations: string[], jobColumns: string[]) {
  return { relations: new Set(relations), jobColumns: new Set(jobColumns) };
}

describe('selectDialect', () => {
  it('matches real pg-boss 12 on shape', () => {
    const match = selectDialect(observed(V12_RELATIONS, V12_JOB_COLUMNS));

    expect(match?.dialect.id).toBe('pgboss-v10plus');
    expect(match?.dialect.supported).toBe(true);
    expect(match?.hasQueueTable).toBe(true);
    expect(match?.hasScheduleTable).toBe(true);
  });

  it('feature-detects the optional columns that widen a diagnosis', () => {
    const match = selectDialect(observed(V12_RELATIONS, V12_JOB_COLUMNS));

    expect(match?.features.has('heartbeatOn')).toBe(true);
    expect(match?.features.has('expireSeconds')).toBe(true);
    expect(match?.features.has('output')).toBe(true);
  });

  it('recognises the pre-v10 layout and refuses it by name', () => {
    const match = selectDialect(observed(V9_RELATIONS, V9_JOB_COLUMNS));

    expect(match?.dialect.id).toBe('pgboss-v9');
    expect(match?.dialect.supported).toBe(false);
    expect(match?.dialect.unsupportedReason).toMatch(/archive/i);
  });

  it('does not match the modern dialect when an archive table is present', () => {
    // A half-migrated database with new column names but the old archive table
    // must not be treated as modern: the archived rows would be invisible.
    const match = selectDialect(observed([...V12_RELATIONS, 'archive'], V12_JOB_COLUMNS));

    expect(match?.dialect.id).not.toBe('pgboss-v10plus');
  });

  it('returns null when no dialect fits', () => {
    expect(selectDialect(observed(['job'], ['id', 'payload', 'status']))).toBeNull();
    expect(selectDialect(observed(['flyway_history'], []))).toBeNull();
  });

  it('tolerates a future release adding columns', () => {
    const match = selectDialect(
      observed(V12_RELATIONS, [...V12_JOB_COLUMNS, 'some_new_column_v13']),
    );

    expect(match?.dialect.id).toBe('pgboss-v10plus');
  });

  it('stops matching if an identifying column is renamed', () => {
    const renamed = V12_JOB_COLUMNS.filter((column) => column !== 'completed_on');

    expect(selectDialect(observed(V12_RELATIONS, renamed))).toBeNull();
  });
});

describe('version reporting', () => {
  it('knows which schema version it was verified against', () => {
    expect(isVerifiedVersion(PGBOSS_MODERN, 37)).toBe(true);
    expect(isVerifiedVersion(PGBOSS_MODERN, 38)).toBe(false);
    expect(isVerifiedVersion(PGBOSS_MODERN, null)).toBe(false);
    expect(highestVerifiedVersion(PGBOSS_MODERN)).toBe(37);
  });

  it('has nothing verified for the unsupported legacy dialect', () => {
    expect(highestVerifiedVersion(PGBOSS_LEGACY)).toBeNull();
  });

  it('lists the supported dialect first so it wins ties', () => {
    expect(DIALECTS[0]?.supported).toBe(true);
  });
});

describe('isInternalQueue', () => {
  it('recognises pg-boss bookkeeping queues', () => {
    expect(isInternalQueue(PGBOSS_MODERN, '__pgboss__send-it')).toBe(true);
    expect(isInternalQueue(PGBOSS_MODERN, 'demo/alpha')).toBe(false);
  });

  it('treats every queue as the operator\'s when no prefix is declared', () => {
    expect(isInternalQueue(PGBOSS_LEGACY, '__pgboss__send-it')).toBe(false);
  });
});

describe('SchemaRefs', () => {
  const match = selectDialect(observed(V12_RELATIONS, V12_JOB_COLUMNS));
  const refs = new SchemaRefs('pgboss', match!);

  it('emits quoted, qualified identifiers', () => {
    expect(refs.jobTable).toBe('"pgboss"."job"');
    expect(refs.job('createdOn')).toBe('"created_on"');
    expect(refs.queueCol('retentionSeconds')).toBe('"retention_seconds"');
  });

  it('refuses a column the running schema does not have', () => {
    const narrow = selectDialect(
      observed(V12_RELATIONS, V12_JOB_COLUMNS.filter((c) => c !== 'heartbeat_on')),
    );
    const narrowRefs = new SchemaRefs('pgboss', narrow!);

    expect(narrowRefs.has('heartbeatOn')).toBe(false);
    expect(() => narrowRefs.job('heartbeatOn')).toThrow(UnsupportedColumnError);
  });

  it('falls back to a SQL expression when a column is absent', () => {
    const narrow = selectDialect(
      observed(V12_RELATIONS, V12_JOB_COLUMNS.filter((c) => c !== 'heartbeat_on')),
    );
    const narrowRefs = new SchemaRefs('pgboss', narrow!);

    expect(narrowRefs.jobOr('heartbeatOn', 'null::timestamptz')).toBe('null::timestamptz');
    expect(refs.jobOr('heartbeatOn', 'null::timestamptz')).toBe('"heartbeat_on"');
  });

  it('rejects a schema name that is not a plain identifier', () => {
    expect(() => new SchemaRefs('pg boss; drop table job', match!).jobTable).toThrow(
      /unsafe SQL identifier/,
    );
  });
});
