import { ConfigError, type EnvLike, type QueueDoctorConfig } from '../config.js';

/**
 * Write configuration, kept apart from the main config on purpose.
 *
 * Writes are opt-in twice over: the `--allow-writes` flag (or
 * `QUEUE_DOCTOR_ALLOW_WRITES`) *and* a dedicated write connection string. Two
 * independent switches, because the failure being guarded against is a
 * server pointed at production by an operator who believed it was read-only.
 *
 * The write URL never falls back to `QUEUE_DOCTOR_DATABASE_URL` or
 * `DATABASE_URL`. A credential that can mutate a queue must be named for that
 * purpose; inheriting one from an ambient variable is exactly the accident
 * this is built to prevent.
 */
export interface WriteConfig {
  readonly databaseUrl: string;
  /** Upper bound on job ids per call, so a bulk change has to be spelled out. */
  readonly maxJobsPerCall: number;
  /** How long a preview's confirmation token stays valid. */
  readonly tokenTtlSeconds: number;
  readonly target: { host: string; port: string; database: string; user: string };
}

export const ALLOW_WRITES_FLAG = '--allow-writes';
export const DEFAULT_MAX_JOBS_PER_CALL = 50;
export const MAX_JOBS_PER_CALL_CEILING = 100;
export const TOKEN_TTL_SECONDS = 300;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function writesRequested(env: EnvLike, argv: readonly string[]): boolean {
  if (argv.includes(ALLOW_WRITES_FLAG)) return true;
  const raw = env['QUEUE_DOCTOR_ALLOW_WRITES']?.trim().toLowerCase();
  return raw !== undefined && TRUTHY.has(raw);
}

/**
 * Returns null when writes are off, which is the default and the normal case.
 * Throws {@link ConfigError} listing every problem when the write setup is
 * partial or contradicts the read setup.
 */
export function loadWriteConfig(
  env: EnvLike,
  argv: readonly string[],
  base: QueueDoctorConfig,
): WriteConfig | null {
  const enabled = writesRequested(env, argv);
  const rawUrl = env['QUEUE_DOCTOR_WRITE_DATABASE_URL']?.trim() ?? '';

  if (!enabled && rawUrl === '') return null;

  const problems: string[] = [];

  if (!enabled) {
    problems.push(
      `QUEUE_DOCTOR_WRITE_DATABASE_URL is set but writes are not enabled. Pass ${ALLOW_WRITES_FLAG} ` +
        '(or QUEUE_DOCTOR_ALLOW_WRITES=true) to enable the write tools, or unset it to stay read-only.',
    );
  }

  if (enabled && rawUrl === '') {
    problems.push(
      'Writes are enabled but QUEUE_DOCTOR_WRITE_DATABASE_URL is not set. Write access needs its own, ' +
        'explicitly configured connection string; it never reuses the read connection.',
    );
  }

  if (base.httpSql !== null) {
    problems.push(
      'Write tools are unavailable over the HTTP SQL transport. That endpoint is read-only by design; ' +
        'remove the write settings, or connect to Postgres directly.',
    );
  }

  let target: WriteConfig['target'] | null = null;
  if (rawUrl !== '') {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
        problems.push(
          `QUEUE_DOCTOR_WRITE_DATABASE_URL must be a postgres:// URL (got ${parsed.protocol}//)`,
        );
      } else {
        target = {
          host: parsed.hostname || 'localhost',
          port: parsed.port || '5432',
          database: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || '(default)',
          user: decodeURIComponent(parsed.username) || '(default)',
        };
      }
    } catch {
      problems.push('QUEUE_DOCTOR_WRITE_DATABASE_URL is not a valid URL');
    }
  }

  let maxJobsPerCall = DEFAULT_MAX_JOBS_PER_CALL;
  const rawMax = env['QUEUE_DOCTOR_WRITE_MAX_JOBS']?.trim();
  if (rawMax !== undefined && rawMax !== '') {
    const parsed = Number(rawMax);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_JOBS_PER_CALL_CEILING) {
      problems.push(
        `QUEUE_DOCTOR_WRITE_MAX_JOBS must be an integer between 1 and ${MAX_JOBS_PER_CALL_CEILING} (got ${JSON.stringify(rawMax)})`,
      );
    } else {
      maxJobsPerCall = parsed;
    }
  }

  if (problems.length > 0 || target === null) throw new ConfigError(problems);

  return { databaseUrl: rawUrl, maxJobsPerCall, tokenTtlSeconds: TOKEN_TTL_SECONDS, target };
}
