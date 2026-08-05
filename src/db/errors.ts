/**
 * Postgres failures that mean something specific to a queue diagnostician, so
 * callers can branch on the condition instead of pattern-matching message
 * strings.
 */

/** `query_canceled` — the statement hit `statement_timeout`. */
export const SQLSTATE_QUERY_CANCELED = '57014';
/** `read_only_sql_transaction` — a write was attempted in a READ ONLY txn. */
export const SQLSTATE_READ_ONLY_TRANSACTION = '25006';
/** `insufficient_privilege` — the role may not touch the relation. */
export const SQLSTATE_INSUFFICIENT_PRIVILEGE = '42501';
/** `undefined_table` — the relation does not exist. */
export const SQLSTATE_UNDEFINED_TABLE = '42P01';
/** `invalid_schema_name` — the schema does not exist. */
export const SQLSTATE_UNDEFINED_SCHEMA = '3F000';

export interface QueueDoctorDbErrorOptions {
  cause?: unknown;
  code?: string | undefined;
  detail?: string | undefined;
}

export class QueueDoctorDbError extends Error {
  /** Postgres SQLSTATE, when the driver supplied one. */
  readonly code: string | undefined;
  /** Postgres `detail` field, when present. */
  readonly detail: string | undefined;

  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'QueueDoctorDbError';
    this.code = options.code;
    this.detail = options.detail;
  }
}

/** The query exceeded `statement_timeout`. */
export class QueryTimeoutError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'QueryTimeoutError';
  }
}

/**
 * A write reached the database despite the READ ONLY transaction. This should
 * be unreachable — every query this server issues is a SELECT — so it means a
 * bug, not a user error, and it is surfaced loudly rather than swallowed.
 */
export class WriteAttemptedError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'WriteAttemptedError';
  }
}

/** A relation or schema the probe expected is absent. */
export class MissingRelationError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'MissingRelationError';
  }
}

function readStringField(err: unknown, key: string): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const value = (err as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Translate a driver error into one of the typed errors above, preserving
 * SQLSTATE and `detail` so a caller (or a log line) keeps the diagnostic
 * information the raw message alone would lose.
 */
export function mapPostgresError(err: unknown, context: string): QueueDoctorDbError {
  const code = readStringField(err, 'code');
  const detail = readStringField(err, 'detail');
  const message = err instanceof Error ? err.message : String(err);
  const options = { cause: err, code, detail };

  switch (code) {
    case SQLSTATE_QUERY_CANCELED:
      return new QueryTimeoutError(
        `${context}: query exceeded statement_timeout — narrow the window or raise QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS`,
        options,
      );
    case SQLSTATE_READ_ONLY_TRANSACTION:
    case SQLSTATE_INSUFFICIENT_PRIVILEGE:
      return new WriteAttemptedError(
        `${context}: statement rejected by the read-only transaction (${code}): ${message}`,
        options,
      );
    case SQLSTATE_UNDEFINED_TABLE:
    case SQLSTATE_UNDEFINED_SCHEMA:
      return new MissingRelationError(`${context}: ${message}`, options);
    default:
      return new QueueDoctorDbError(`${context}: ${message}`, options);
  }
}
