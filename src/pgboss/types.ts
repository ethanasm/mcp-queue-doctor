/**
 * The adapter boundary.
 *
 * Diagnosis rules are written against this vocabulary, never against pg-boss
 * SQL. pg-boss is the only adapter that ships today; BullMQ and Celery are
 * deliberately deferred rather than designed-in. The boundary exists now so
 * that queue-specific schema knowledge cannot quietly leak into the rule
 * engine, which is the thing that would make a second adapter expensive later.
 *
 * Phase 0 defines only what the schema probe needs. Phase 1 extends this with
 * job, queue, and schedule reads.
 */

export interface SchemaProbe {
  /** Schema that was inspected. */
  readonly schema: string;
  /** Every table visible to the connected role in that schema. */
  readonly tables: readonly string[];
  /**
   * The integer schema version pg-boss records in its `version` table, when
   * present. Reported verbatim for the operator; support is decided from
   * observed capabilities rather than from this number, because the mapping
   * from pg-boss release to schema version is not stable enough to hard-code.
   */
  readonly schemaVersion: number | null;
  readonly hasJobTable: boolean;
  readonly hasScheduleTable: boolean;
  /**
   * pg-boss kept completed and failed jobs in a separate `archive` table
   * before v10. Its presence is the signal for the two-table era this server
   * does not support.
   */
  readonly hasArchiveTable: boolean;
  /** Columns of the job table that the probe expected but did not find. */
  readonly missingJobColumns: readonly string[];
  /** Whether the schema is usable at all. */
  readonly supported: boolean;
  /** Human-readable verdict — always populated, for supported schemas too. */
  readonly reason: string;
  /**
   * Things that work, but with reduced capability (e.g. no `schedule` table,
   * so cron expectations cannot be auto-derived).
   */
  readonly limitations: readonly string[];
}

export interface QueueAdapter {
  /** Stable identifier for the backing queue system, e.g. `pg-boss`. */
  readonly name: string;
  /**
   * Inspect the target schema and decide whether this adapter can speak to
   * it. Implementations must not throw for an unsupported schema — an
   * unsupported result is data, and reporting it clearly is the point.
   */
  probeSchema(): Promise<SchemaProbe>;
}
