import pg from 'pg';

import type { QueueDoctorConfig } from '../config.js';
import { ReadOnlyDb } from './readonly.js';

/**
 * `pg` is a CommonJS package; under NodeNext the named exports are only
 * reliably reachable through the default import.
 */
const { Pool } = pg;

/**
 * Build the read-only accessor the server uses.
 *
 * `default_transaction_read_only` is requested at connection level as a second
 * line of defence: `ReadOnlyDb` already opens every transaction with
 * `BEGIN READ ONLY`, and this makes a stray statement issued outside that
 * wrapper fail too. Belt and braces, because the cost is one connection
 * option and the failure mode it guards against is writing to production.
 */
export function createReadOnlyDb(config: QueueDoctorConfig): ReadOnlyDb {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    application_name: 'mcp-queue-doctor',
    options: '-c default_transaction_read_only=on',
    // A diagnostic tool should be a negligible guest in someone's connection
    // budget; it issues short, infrequent queries.
    max: 4,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });

  // No cast needed: `pg.Pool` structurally satisfies `ClientPool`, which is
  // the point of declaring that interface narrowly.
  return new ReadOnlyDb(pool, {
    statementTimeoutMs: config.statementTimeoutMs,
    maxRows: config.maxRows,
  });
}
