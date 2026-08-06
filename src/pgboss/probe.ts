import { qualify, asIntOrNull } from '../db/identifier.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import {
  DIALECTS,
  highestVerifiedVersion,
  isVerifiedVersion,
  selectDialect,
  type DialectMatch,
} from './dialect.js';
import { SchemaRefs } from './sql.js';
import type { QueueCapabilities, SchemaProbe } from '../queue/types.js';

/** Nothing can be answered when no dialect matched. */
const NO_CAPABILITIES: QueueCapabilities = {
  retainsFinishedJobs: false,
  jobExpiry: false,
  heartbeats: false,
  schedules: false,
  queueConfig: false,
  firingHistory: false,
};

interface TableNameRow {
  table_name: string;
}

interface ColumnNameRow {
  column_name: string;
}

interface VersionRow {
  version: number | string | null;
}

export interface ProbeResult {
  readonly probe: SchemaProbe;
  /** Present only when a supported dialect matched. */
  readonly refs: SchemaRefs | null;
}

/**
 * Inspect a schema and decide which dialect — if any — describes it.
 *
 * The order matters: shape first, version second. `information_schema` tells
 * us what is really there; the version integer is recorded for the operator
 * and used to flag "newer than anything verified", but it never picks the SQL.
 * Guessing a release→schema-version mapping is precisely how a diagnostic
 * starts confidently lying.
 */
export async function probeSchema(db: ReadOnlyDb, schema: string): Promise<ProbeResult> {
  const tableRows = await db.query<TableNameRow>(
    `select table_name
       from information_schema.tables
      where table_schema = $1
      order by table_name`,
    [schema],
    // information_schema is chatty; the probe must not be clipped by the
    // caller's row budget or it would misreport a table as absent.
    { maxRows: 10_000 },
  );

  const tables = tableRows.rows.map((row) => row.table_name);
  const relations = new Set(tables);

  if (tables.length === 0) {
    return {
      refs: null,
      probe: {
        backend: 'pg-boss',
        capabilities: NO_CAPABILITIES,
        schema,
        tables,
        schemaVersion: null,
        dialect: null,
        features: [],
        hasQueueTable: false,
        hasScheduleTable: false,
        supported: false,
        reason:
          `Schema "${schema}" is empty or not visible to this role. ` +
          'Check QUEUE_DOCTOR_SCHEMA, and that the role has USAGE on the schema and SELECT on its tables.',
        limitations: [],
      },
    };
  }

  // Every known dialect calls the job relation "job"; read its columns once
  // and let the dialects compete over the result.
  const jobColumns = await readColumns(db, schema, 'job');
  const schemaVersion = relations.has('version') ? await readVersion(db, schema) : null;

  const match = selectDialect({ relations, jobColumns });

  if (match === null) {
    return {
      refs: null,
      probe: {
        backend: 'pg-boss',
        capabilities: NO_CAPABILITIES,
        schema,
        tables,
        schemaVersion,
        dialect: null,
        features: [],
        hasQueueTable: false,
        hasScheduleTable: false,
        supported: false,
        reason: describeNoMatch(schema, relations, jobColumns, schemaVersion),
        limitations: [],
      },
    };
  }

  const { dialect } = match;
  const versionVerified = isVerifiedVersion(dialect, schemaVersion);
  const limitations = collectLimitations(match, schemaVersion, versionVerified);

  return {
    refs: dialect.supported ? new SchemaRefs(schema, match) : null,
    probe: {
      backend: 'pg-boss',
      capabilities: {
        // pg-boss keeps terminal rows until retention deletes them, which is
        // what makes windowed counts and the retention-window rule possible.
        retainsFinishedJobs: dialect.supported,
        jobExpiry: match.features.has('expireSeconds'),
        heartbeats: match.features.has('heartbeatOn'),
        schedules: match.hasScheduleTable,
        queueConfig: match.hasQueueTable,
        firingHistory: dialect.supported,
      },
      schema,
      tables,
      schemaVersion,
      dialect: {
        id: dialect.id,
        label: dialect.label,
        supported: dialect.supported,
        versionVerified,
        verifiedAgainst: dialect.verifiedAgainst.map((entry) => ({ ...entry })),
      },
      features: [...match.features].sort(),
      hasQueueTable: match.hasQueueTable,
      hasScheduleTable: match.hasScheduleTable,
      supported: dialect.supported,
      reason: dialect.supported
        ? `Schema "${schema}" matches ${dialect.label}.`
        : `Schema "${schema}" matches ${dialect.label}, which this server does not support. ${dialect.unsupportedReason ?? ''}`.trim(),
      limitations,
    },
  };
}

async function readColumns(
  db: ReadOnlyDb,
  schema: string,
  table: string,
): Promise<Set<string>> {
  const rows = await db.query<ColumnNameRow>(
    `select column_name
       from information_schema.columns
      where table_schema = $1 and table_name = $2`,
    [schema, table],
    { maxRows: 10_000 },
  );
  return new Set(rows.rows.map((row) => row.column_name));
}

async function readVersion(db: ReadOnlyDb, schema: string): Promise<number | null> {
  const rows = await db.query<VersionRow>(
    `select version from ${qualify(schema, 'version')} limit 1`,
    [],
    { maxRows: 1 },
  );
  return asIntOrNull(rows.rows[0]?.version);
}

/**
 * Feature gaps and version drift, phrased as things the operator can act on.
 * These reduce what can be diagnosed; they do not block use.
 */
function collectLimitations(
  match: DialectMatch,
  schemaVersion: number | null,
  versionVerified: boolean,
): string[] {
  const limitations: string[] = [];
  const { dialect } = match;

  if (!dialect.supported) return limitations;

  if (!match.hasScheduleTable) {
    limitations.push(
      'No schedule table — cron expectations cannot be derived automatically, so missed-schedule ' +
        'detection is unavailable.',
    );
  }
  if (!match.hasQueueTable) {
    limitations.push(
      'No queue table — per-queue configuration (expiry, retention, retry limit) is unavailable, ' +
        'so expiry-overrun and retention-window findings are reduced to heuristics.',
    );
  }
  if (!match.features.has('heartbeatOn')) {
    limitations.push(
      'No heartbeat column — a stuck job can only be detected by age, not by a worker that stopped ' +
        'checking in.',
    );
  }
  if (!match.features.has('expireSeconds')) {
    limitations.push(
      'No expiry column — jobs killed at their expiry cannot be told apart from jobs that failed on ' +
        'their own.',
    );
  }

  if (!versionVerified) {
    const highest = highestVerifiedVersion(dialect);
    if (schemaVersion === null) {
      limitations.push(
        `Schema version could not be read; ${dialect.id} was matched on table shape alone.`,
      );
    } else if (highest !== null && schemaVersion > highest) {
      limitations.push(
        `Schema version ${schemaVersion} is newer than the highest verified for this dialect ` +
          `(${highest}). The shape still matches, so queries should be correct — but if results look ` +
          'wrong, pg-boss may have changed something this server has not caught up with.',
      );
    } else {
      limitations.push(
        `Schema version ${schemaVersion} has not been explicitly verified against ${dialect.id}; ` +
          'it was matched on table shape.',
      );
    }
  }

  return limitations;
}

/**
 * When nothing matched, say what was actually found. "Unsupported schema" with
 * no detail leaves an operator with nowhere to go; naming the missing columns
 * usually points straight at the cause.
 */
function describeNoMatch(
  schema: string,
  relations: ReadonlySet<string>,
  jobColumns: ReadonlySet<string>,
  schemaVersion: number | null,
): string {
  if (!relations.has('job')) {
    return (
      `Schema "${schema}" has no "job" table, so it does not look like a pg-boss installation. ` +
      `Tables found: ${[...relations].slice(0, 20).join(', ') || '(none)'}.`
    );
  }

  const attempts = DIALECTS.map((dialect) => {
    const missing = dialect.identifyingJobColumns
      .map((key) => dialect.jobColumns[key])
      .filter((physical): physical is string => physical !== undefined)
      .filter((physical) => !jobColumns.has(physical));
    const blocked = (dialect.disqualifyingRelations ?? []).filter((relation) =>
      relations.has(relation),
    );
    if (blocked.length > 0) {
      return `${dialect.id}: ruled out by the presence of ${blocked.join(', ')}`;
    }
    return `${dialect.id}: missing ${missing.join(', ') || '(nothing — should have matched)'}`;
  });

  return (
    `Schema "${schema}" has a "job" table but matches no known pg-boss layout` +
    `${schemaVersion === null ? '' : ` (schema version ${schemaVersion})`}. ` +
    `Tried — ${attempts.join('; ')}. ` +
    'If this is a pg-boss version newer than this server knows about, the dialect table in ' +
    'src/pgboss/dialect.ts is where support is added.'
  );
}
