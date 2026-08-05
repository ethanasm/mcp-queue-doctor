import { qualify, quoteIdentifier } from '../db/identifier.js';
import type {
  DialectMatch,
  DialectSpec,
  JobColumnKey,
  QueueColumnKey,
  ScheduleColumnKey,
} from './dialect.js';

export class UnsupportedColumnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedColumnError';
  }
}

/**
 * Turns a resolved dialect into the identifiers queries are built from.
 *
 * No query in this codebase writes a pg-boss table or column name as a
 * literal. They ask this object, which reads the dialect — so adapting to a
 * renamed column is an edit to `dialect.ts` and nothing else, and a query that
 * depends on a column the running pg-boss does not have fails loudly at
 * construction rather than as a confusing SQL error.
 */
export class SchemaRefs {
  readonly schema: string;
  readonly dialect: DialectSpec;
  readonly features: ReadonlySet<JobColumnKey>;
  readonly hasQueueTable: boolean;
  readonly hasScheduleTable: boolean;

  constructor(schema: string, match: DialectMatch) {
    this.schema = schema;
    this.dialect = match.dialect;
    this.features = match.features;
    this.hasQueueTable = match.hasQueueTable;
    this.hasScheduleTable = match.hasScheduleTable;
  }

  get jobTable(): string {
    return qualify(this.schema, this.dialect.relations.job);
  }

  get queueTable(): string {
    const relation = this.dialect.relations.queue;
    if (relation === undefined || !this.hasQueueTable) {
      throw new UnsupportedColumnError(
        `Dialect ${this.dialect.id} has no queue table in this database.`,
      );
    }
    return qualify(this.schema, relation);
  }

  get scheduleTable(): string {
    const relation = this.dialect.relations.schedule;
    if (relation === undefined || !this.hasScheduleTable) {
      throw new UnsupportedColumnError(
        `Dialect ${this.dialect.id} has no schedule table in this database.`,
      );
    }
    return qualify(this.schema, relation);
  }

  /** True when the running schema actually has this logical column. */
  has(key: JobColumnKey): boolean {
    return this.features.has(key);
  }

  /** Quoted physical name of a job column. Throws when it is not available. */
  job(key: JobColumnKey): string {
    const physical = this.dialect.jobColumns[key];
    if (physical === undefined || !this.features.has(key)) {
      throw new UnsupportedColumnError(
        `Job column "${key}" is not available in dialect ${this.dialect.id}.`,
      );
    }
    return quoteIdentifier(physical);
  }

  /**
   * Quoted physical name, or a SQL fallback expression when the column is
   * absent. This is how a diagnosis degrades on an older layout instead of
   * refusing outright — e.g. heartbeat staleness falls back to NULL where
   * `heartbeat_on` does not exist.
   */
  jobOr(key: JobColumnKey, fallbackSql: string): string {
    return this.has(key) ? this.job(key) : fallbackSql;
  }

  queueCol(key: QueueColumnKey): string {
    const physical = this.dialect.queueColumns?.[key];
    if (physical === undefined) {
      throw new UnsupportedColumnError(
        `Queue column "${key}" is not available in dialect ${this.dialect.id}.`,
      );
    }
    return quoteIdentifier(physical);
  }

  scheduleCol(key: ScheduleColumnKey): string {
    const physical = this.dialect.scheduleColumns?.[key];
    if (physical === undefined) {
      throw new UnsupportedColumnError(
        `Schedule column "${key}" is not available in dialect ${this.dialect.id}.`,
      );
    }
    return quoteIdentifier(physical);
  }
}
