import { quoteIdentifier } from '../config.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import type { QueueAdapter, SchemaProbe } from './types.js';

/**
 * Columns the diagnosis rules read from the job table. Deliberately a small,
 * high-confidence core rather than pg-boss's full column list: the probe's job
 * is to establish that this looks like a job table we can reason about, not to
 * assert a byte-exact schema that a point release could widen.
 */
export const REQUIRED_JOB_COLUMNS = [
  'name',
  'state',
  'created_on',
  'completed_on',
] as const;

const JOB_TABLE = 'job';
const SCHEDULE_TABLE = 'schedule';
const ARCHIVE_TABLE = 'archive';
const VERSION_TABLE = 'version';

interface TableNameRow {
  table_name: string;
}

interface ColumnNameRow {
  column_name: string;
}

interface VersionRow {
  version: number | string | null;
}

/**
 * pg-boss adapter.
 *
 * The support verdict is capability-based, not version-number-based, and that
 * is a deliberate choice paid for in production: showbook's health check broke
 * against a pg-boss upgrade that removed `pgboss.archive`, and every run
 * afterwards raised SQLSTATE 42P01 while reporting a plausible-looking
 * "missed schedules" warning. Wrong diagnoses are worse than no diagnoses, so
 * this server establishes what the schema actually offers before answering
 * anything, and says so plainly when it cannot.
 */
export class PgBossAdapter implements QueueAdapter {
  readonly name = 'pg-boss';

  readonly #db: ReadOnlyDb;
  readonly #schema: string;

  constructor(db: ReadOnlyDb, schema: string) {
    this.#db = db;
    this.#schema = schema;
  }

  async probeSchema(): Promise<SchemaProbe> {
    const tableRows = await this.#db.query<TableNameRow>(
      `select table_name
         from information_schema.tables
        where table_schema = $1
        order by table_name`,
      [this.#schema],
      // information_schema is chatty on databases with many relations; the
      // probe must not be capped by the caller's row budget.
      { maxRows: 10_000 },
    );

    const tables = tableRows.rows.map((row) => row.table_name);
    const tableSet = new Set(tables);

    const hasJobTable = tableSet.has(JOB_TABLE);
    const hasScheduleTable = tableSet.has(SCHEDULE_TABLE);
    const hasArchiveTable = tableSet.has(ARCHIVE_TABLE);

    const missingJobColumns = hasJobTable ? await this.#findMissingJobColumns() : [];
    const schemaVersion = tableSet.has(VERSION_TABLE) ? await this.#readSchemaVersion() : null;

    const limitations: string[] = [];
    if (!hasScheduleTable) {
      limitations.push(
        `No ${this.#schema}.${SCHEDULE_TABLE} table — cron expectations cannot be derived automatically and must be supplied via the config file.`,
      );
    }

    const verdict = decideSupport({
      schema: this.#schema,
      tableCount: tables.length,
      hasJobTable,
      hasArchiveTable,
      missingJobColumns,
    });

    return {
      schema: this.#schema,
      tables,
      schemaVersion,
      hasJobTable,
      hasScheduleTable,
      hasArchiveTable,
      missingJobColumns,
      supported: verdict.supported,
      reason: verdict.reason,
      limitations,
    };
  }

  async #findMissingJobColumns(): Promise<string[]> {
    const columnRows = await this.#db.query<ColumnNameRow>(
      `select column_name
         from information_schema.columns
        where table_schema = $1 and table_name = $2`,
      [this.#schema, JOB_TABLE],
      { maxRows: 10_000 },
    );
    const present = new Set(columnRows.rows.map((row) => row.column_name));
    return REQUIRED_JOB_COLUMNS.filter((column) => !present.has(column));
  }

  async #readSchemaVersion(): Promise<number | null> {
    // The schema name is validated as an identifier at config load and quoted
    // here; it cannot be bound as a parameter in a FROM clause.
    const rows = await this.#db.query<VersionRow>(
      `select version from ${quoteIdentifier(this.#schema)}.${quoteIdentifier(VERSION_TABLE)} limit 1`,
      [],
      { maxRows: 1 },
    );
    const raw = rows.rows[0]?.version;
    if (raw === null || raw === undefined) return null;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
}

interface SupportInput {
  schema: string;
  tableCount: number;
  hasJobTable: boolean;
  hasArchiveTable: boolean;
  missingJobColumns: readonly string[];
}

/**
 * Pure so the support matrix is unit-testable without a database — each branch
 * below is a schema shape someone will actually point this server at.
 */
export function decideSupport(input: SupportInput): { supported: boolean; reason: string } {
  if (input.tableCount === 0) {
    return {
      supported: false,
      reason: `Schema "${input.schema}" is empty or not visible to this role. Check QUEUE_DOCTOR_SCHEMA and the role's USAGE grant.`,
    };
  }

  if (!input.hasJobTable) {
    return {
      supported: false,
      reason: `Schema "${input.schema}" has no ${JOB_TABLE} table, so it does not look like a pg-boss installation.`,
    };
  }

  if (input.hasArchiveTable) {
    return {
      supported: false,
      reason:
        `Schema "${input.schema}" still has an ${ARCHIVE_TABLE} table, which pg-boss removed in v10. ` +
        'This server supports the v10+ single-table schema only; diagnosing a two-table installation would ' +
        'silently miss every completed and failed job that had already been archived.',
    };
  }

  if (input.missingJobColumns.length > 0) {
    return {
      supported: false,
      reason:
        `Table "${input.schema}".${JOB_TABLE} is missing expected column(s): ${input.missingJobColumns.join(', ')}. ` +
        'The schema is not shaped the way this server reads it.',
    };
  }

  return {
    supported: true,
    reason: `Schema "${input.schema}" looks like a pg-boss v10+ installation.`,
  };
}
