import type { QueueDoctorConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { WriteConfig } from './config.js';
import { createWriteDb, type WriteDb } from './db.js';
import { GraphileWriteBackend } from './graphile.js';
import { ConfirmationStore } from './plan.js';
import { PgBossWriteBackend } from './pgboss.js';
import type { WriteBackend } from './types.js';

export { loadWriteConfig, ALLOW_WRITES_FLAG, type WriteConfig } from './config.js';

/** Everything the write tools need. Exists only when writes were enabled. */
export interface WriteToolDeps {
  readonly backend: WriteBackend;
  readonly db: WriteDb;
  readonly write: WriteConfig;
  readonly confirmations: ConfirmationStore;
  readonly logger: Logger;
}

export function createWriteBackend(db: WriteDb, config: QueueDoctorConfig): WriteBackend {
  switch (config.backend) {
    case 'graphile':
      return new GraphileWriteBackend(db.reader, config.schema);
    case 'pgboss':
      return new PgBossWriteBackend(db.reader, config.schema);
  }
}

export function createWriteToolDeps(
  write: WriteConfig,
  config: QueueDoctorConfig,
  logger: Logger,
): WriteToolDeps {
  const db = createWriteDb(write, {
    statementTimeoutMs: config.statementTimeoutMs,
    maxRows: config.maxRows,
  });
  return {
    backend: createWriteBackend(db, config),
    db,
    write,
    confirmations: new ConfirmationStore(write.tokenTtlSeconds),
    logger: logger.child({ component: 'writes' }),
  };
}
