import type { QueueDoctorConfig } from '../config.js';
import type { ReadOnlyDb } from '../db/readonly.js';
import { GraphileWorkerAdapter } from '../graphile/adapter.js';
import { PgBossAdapter } from '../pgboss/adapter.js';
import type { QueueAdapter } from './types.js';

/** Build the adapter for the configured backend. */
export function createAdapter(db: ReadOnlyDb, config: QueueDoctorConfig): QueueAdapter {
  switch (config.backend) {
    case 'graphile':
      return new GraphileWorkerAdapter(db, config.schema);
    case 'pgboss':
      return new PgBossAdapter(db, config.schema);
  }
}
