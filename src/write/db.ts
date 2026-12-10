import pg from 'pg';

import { QueueDoctorDbError } from '../db/errors.js';
import { ReadOnlyDb, type ClientPool } from '../db/readonly.js';
import type { SqlExecutor } from './types.js';
import type { WriteConfig } from './config.js';

const { Pool } = pg;

/** A pooled client that can also report affected row counts. */
export interface WriteClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: unknown[]; rowCount?: number | null }>;
  release(): void;
}

export interface WritePool {
  connect(): Promise<WriteClient>;
  end(): Promise<void>;
}

export const WRITE_TXN_BEGIN = 'BEGIN READ WRITE';
export const WRITE_TXN_COMMIT = 'COMMIT';
export const WRITE_TXN_ROLLBACK = 'ROLLBACK';
export const WRITE_TXN_SET_TIMEOUT = "select set_config('statement_timeout', $1, true)";
export const WRITE_TXN_SET_LOCK_TIMEOUT = "select set_config('lock_timeout', $1, true)";

/**
 * The only object in this server that can change a queue.
 *
 * It owns a connection pool that is separate from the read path's, built from
 * `QUEUE_DOCTOR_WRITE_DATABASE_URL` and nothing else, so turning writes on
 * leaves `ReadOnlyDb` and its `default_transaction_read_only` connections
 * exactly as they were.
 *
 * Two doors:
 *
 * - `reader` is a {@link ReadOnlyDb} over *this* pool. Previews are read
 *   through it, so a preview always describes the database that would be
 *   written, and Postgres itself refuses any write during a preview.
 * - `transact` runs one read-write transaction and commits only if the
 *   callback returns. Anything thrown rolls the whole change back.
 */
export class WriteDb {
  readonly reader: ReadOnlyDb;
  readonly #pool: WritePool;
  readonly #statementTimeoutMs: number;

  constructor(pool: WritePool, options: { statementTimeoutMs: number; maxRows: number }) {
    this.#pool = pool;
    this.#statementTimeoutMs = options.statementTimeoutMs;
    // ReadOnlyDb only needs the narrower ClientPool shape, which WritePool satisfies.
    const readPool: ClientPool = pool;
    this.reader = new ReadOnlyDb(readPool, options);
  }

  async transact<T>(work: (sql: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let committed = false;
    try {
      await client.query(WRITE_TXN_BEGIN);
      await client.query(WRITE_TXN_SET_TIMEOUT, [String(this.#statementTimeoutMs)]);
      // A worker holding a row lock must not make the write hang: fail fast and
      // let the operator retry rather than queueing behind a live job.
      await client.query(WRITE_TXN_SET_LOCK_TIMEOUT, [String(Math.min(this.#statementTimeoutMs, 5_000))]);
      const result = await work(client);
      await client.query(WRITE_TXN_COMMIT);
      committed = true;
      return result;
    } catch (err) {
      throw asWriteError(err);
    } finally {
      if (!committed) {
        try {
          await client.query(WRITE_TXN_ROLLBACK);
        } catch {
          /* connection is gone; nothing was committed */
        }
      }
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

/**
 * Driver errors carry a SQLSTATE; keep it, and say plainly that nothing was
 * written. Our own errors (a plan that drifted, a count that did not match)
 * pass through untouched, since they already say what happened.
 */
function asWriteError(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || err instanceof QueueDoctorDbError) return err;
  const detail = (err as { detail?: unknown }).detail;
  const message = err instanceof Error ? err.message : JSON.stringify(err);
  return new QueueDoctorDbError(`write rolled back, nothing changed (${code}): ${message}`, {
    cause: err,
    code,
    detail: typeof detail === 'string' ? detail : undefined,
  });
}

export function createWriteDb(
  write: WriteConfig,
  options: { statementTimeoutMs: number; maxRows: number },
): WriteDb {
  const pool = new Pool({
    connectionString: write.databaseUrl,
    // Distinct from the read pool's name, so a DBA can tell the two apart in
    // pg_stat_activity and revoke one without the other.
    application_name: 'mcp-queue-doctor-writes',
    // Writes are rare, human-confirmed and one at a time.
    max: 1,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });
  return new WriteDb(pool, options);
}
