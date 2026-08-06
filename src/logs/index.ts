import type { QueueDoctorConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { AxiomLogProvider } from './axiom.js';
import { NullLogProvider, type LogProvider } from './types.js';

export * from './types.js';
export { AxiomLogProvider } from './axiom.js';

/**
 * Pick a log provider from configuration. Absent configuration is the normal
 * case and yields the null provider — correlation is an enhancement, never a
 * requirement.
 */
export function createLogProvider(config: QueueDoctorConfig, logger: Logger): LogProvider {
  if (config.axiom === null) return new NullLogProvider();
  return new AxiomLogProvider(config.axiom, logger);
}
