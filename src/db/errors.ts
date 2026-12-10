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
 * The caller gave up on the query (a cancelled task, say) and it was stopped.
 * Distinct from `QueryTimeoutError`: Postgres reports both as `57014`, but one
 * is a budget being hit and the other is a request being withdrawn, and only
 * the first is worth telling an operator to tune.
 */
export class QueryCancelledError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'QueryCancelledError';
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

/**
 * The transport refused the request because too many queries were sent in too
 * short a window. Only reachable over the HTTP transport — a direct Postgres
 * connection has no such budget — so it carries the server's `retry-after` to
 * turn "it broke" into "wait this long".
 */
export class RateLimitedError extends QueueDoctorDbError {
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    options: QueueDoctorDbErrorOptions & { retryAfterSeconds?: number | undefined } = {},
  ) {
    super(message, options);
    this.name = 'RateLimitedError';
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/** The transport rejected our credentials, so no query was ever run. */
export class TransportAuthError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'TransportAuthError';
  }
}

/** The transport itself failed — DNS, TLS, connection refused, non-JSON body. */
export class TransportError extends QueueDoctorDbError {
  constructor(message: string, options: QueueDoctorDbErrorOptions = {}) {
    super(message, options);
    this.name = 'TransportError';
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
  // A transport that already knows what went wrong (the HTTP executor reads a
  // structured error envelope) has strictly better information than anything
  // recoverable from a driver error's shape. Don't re-wrap and lose it.
  if (err instanceof QueueDoctorDbError) return err;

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
