import { mapPostgresError } from './errors.js';

/**
 * The minimum a client must do for us. Declared structurally rather than
 * importing `pg`'s `PoolClient` so the unit tests can drive the wrapper with a
 * scripted fake and assert on the exact statement sequence — no database, no
 * container, no network in CI.
 */
export interface QueryableClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{
    rows: unknown[];
    /**
     * Set by transports that apply their own row cap before we see the rows.
     * A direct `pg` connection never sets it; the HTTP executor does, because
     * the far end truncates at its own limit and silently short results are
     * exactly the failure this flag exists to prevent.
     */
    truncated?: boolean;
  }>;
  release(): void;
}

export interface ClientPool {
  connect(): Promise<QueryableClient>;
  end(): Promise<void>;
}

export interface ReadOnlyResult<TRow> {
  /** Rows returned, after the row cap is applied. */
  readonly rows: readonly TRow[];
  /** Number of rows actually returned (i.e. `rows.length`). */
  readonly rowCount: number;
  /** True when the row cap discarded rows the query had produced. */
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export interface ReadOnlyDbOptions {
  readonly statementTimeoutMs: number;
  readonly maxRows: number;
  /**
   * Guards against a wrapper bug (or a paused debugger) pinning an open
   * transaction and, with it, a slot in the connection pool.
   */
  readonly idleInTransactionTimeoutMs?: number;
}

export interface QueryOverrides {
  readonly statementTimeoutMs?: number;
  readonly maxRows?: number;
}

const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000;

/**
 * The exact statements `ReadOnlyDb` issues to shape its transaction, as
 * constants rather than inline literals.
 *
 * A transport that is not a raw Postgres connection has to recognise these and
 * handle them itself — the HTTP executor's far end opens its own READ ONLY
 * transaction per request, so it swallows them rather than forwarding. Sharing
 * the constants makes that coupling explicit and compiler-checked instead of a
 * pair of string literals in two files that must never drift apart.
 */
export const TXN_BEGIN = 'BEGIN READ ONLY';
export const TXN_ROLLBACK = 'ROLLBACK';
export const TXN_SET_STATEMENT_TIMEOUT = "select set_config('statement_timeout', $1, true)";
export const TXN_SET_IDLE_TIMEOUT =
  "select set_config('idle_in_transaction_session_timeout', $1, true)";

/** Every statement above, for transports that need to filter them out. */
export const SESSION_CONTROL_STATEMENTS: ReadonlySet<string> = new Set([
  TXN_BEGIN,
  TXN_ROLLBACK,
  TXN_SET_STATEMENT_TIMEOUT,
  TXN_SET_IDLE_TIMEOUT,
]);

/**
 * Every query this server runs goes through here, and the constraints are
 * enforced by the database rather than by convention:
 *
 * 1. `BEGIN READ ONLY` — Postgres itself rejects any write, so a bug in a
 *    future diagnosis rule cannot mutate a queue it was only meant to inspect.
 *    This is the property that makes it safe to point the tool at production.
 * 2. `statement_timeout` — a diagnostic must never become the outage. Set via
 *    `set_config(..., is_local => true)` because `SET` does not accept bind
 *    parameters, and interpolating a number into SQL is a habit worth not
 *    forming.
 * 3. A row cap — findings must fit in an agent's context window. Callers get
 *    an explicit `truncated` flag instead of a silently short list.
 * 4. `ROLLBACK`, always — nothing this server does is ever meant to persist,
 *    so the transaction is discarded rather than committed.
 */
export class ReadOnlyDb {
  readonly #pool: ClientPool;
  readonly #options: Required<ReadOnlyDbOptions>;

  constructor(pool: ClientPool, options: ReadOnlyDbOptions) {
    this.#pool = pool;
    this.#options = {
      statementTimeoutMs: options.statementTimeoutMs,
      maxRows: options.maxRows,
      idleInTransactionTimeoutMs:
        options.idleInTransactionTimeoutMs ?? DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    };
  }

  async query<TRow>(
    sql: string,
    params: readonly unknown[] = [],
    overrides: QueryOverrides = {},
  ): Promise<ReadOnlyResult<TRow>> {
    const statementTimeoutMs = overrides.statementTimeoutMs ?? this.#options.statementTimeoutMs;
    const maxRows = overrides.maxRows ?? this.#options.maxRows;

    const client = await this.#pool.connect();
    const startedAt = performance.now();
    try {
      await client.query(TXN_BEGIN);
      await client.query(TXN_SET_STATEMENT_TIMEOUT, [String(statementTimeoutMs)]);
      await client.query(TXN_SET_IDLE_TIMEOUT, [
        String(this.#options.idleInTransactionTimeoutMs),
      ]);

      const result = await client.query(sql, params);
      const all = (result.rows ?? []) as TRow[];
      // Either cap can bite: ours here, or the transport's before we saw the
      // rows. Reporting the union keeps `truncated` meaning "there was more".
      const truncated = all.length > maxRows || result.truncated === true;
      const rows = all.length > maxRows ? all.slice(0, maxRows) : all;

      return {
        rows,
        rowCount: rows.length,
        truncated,
        elapsedMs: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      throw mapPostgresError(err, 'query failed');
    } finally {
      // The transaction is read-only, so rolling back is both correct and
      // cheaper than committing. If the connection already died the ROLLBACK
      // is moot — never let it mask the original error.
      try {
        await client.query(TXN_ROLLBACK);
      } catch {
        /* connection is gone; the pool will discard it on release */
      }
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}
