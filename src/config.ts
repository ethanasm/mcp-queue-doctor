import { isValidIdentifier, quoteIdentifier } from './db/identifier.js';
import { parseThresholds } from './diagnose/thresholds.js';
import type { RuleThresholds } from './diagnose/types.js';
import { isLogLevel, type LogLevel } from './logger.js';
import type { AxiomConfig } from './logs/axiom.js';

// Re-exported so configuration consumers have one import site for the
// identifier rules that govern QUEUE_DOCTOR_SCHEMA.
export { isValidIdentifier, quoteIdentifier };

/**
 * Configuration is read once at startup and validated as a whole, so a
 * misconfigured server fails immediately with every problem listed at once
 * rather than surfacing them one failed tool call at a time.
 */
export const BACKENDS = ['pgboss', 'graphile'] as const;
export type Backend = (typeof BACKENDS)[number];

/** Each backend installs into a different schema by default. */
const DEFAULT_SCHEMA_FOR: Record<Backend, string> = {
  pgboss: 'pgboss',
  graphile: 'graphile_worker',
};

export interface QueueDoctorConfig {
  /** Queue system to diagnose. */
  readonly backend: Backend;
  /** Postgres connection string. Empty when `httpSql` is configured instead. */
  readonly databaseUrl: string;
  /**
   * Run SQL over an HTTPS read-only endpoint rather than a Postgres
   * connection. Null is the normal case. Set when the database is deliberately
   * unreachable and the application in front of it is not.
   */
  readonly httpSql: HttpSqlEndpointConfig | null;
  /** Schema pg-boss was installed into. */
  readonly schema: string;
  /** Per-query `statement_timeout`, applied inside the read-only transaction. */
  readonly statementTimeoutMs: number;
  /** Hard cap on rows returned to the caller from any single query. */
  readonly maxRows: number;
  readonly logLevel: LogLevel;
  /** Rule thresholds, defaults merged with any operator overrides. */
  readonly thresholds: RuleThresholds;
  /** Threshold keys the operator actually set — reported by `server_info`. */
  readonly overriddenThresholds: readonly (keyof RuleThresholds)[];
  /**
   * Optional log-correlation backend. Null is the normal case: correlation
   * enriches findings but the server is fully useful without it.
   */
  readonly axiom: AxiomConfig | null;
}

export interface HttpSqlEndpointConfig {
  readonly url: string;
  readonly token: string;
}

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export const DEFAULT_SCHEMA = 'pgboss';
export const DEFAULT_BACKEND: Backend = 'pgboss';
export const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_ROWS = 500;
export const DEFAULT_LOG_LEVEL: LogLevel = 'info';

const MAX_IDENTIFIER_BYTES = 63;

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  { min, max, name }: { min: number; max: number; name: string },
  problems: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    problems.push(`${name} must be an integer (got ${JSON.stringify(raw)})`);
    return fallback;
  }
  if (parsed < min || parsed > max) {
    problems.push(`${name} must be between ${min} and ${max} (got ${parsed})`);
    return fallback;
  }
  return parsed;
}

export type EnvLike = Record<string, string | undefined>;

export function loadConfig(env: EnvLike = process.env): QueueDoctorConfig {
  const problems: string[] = [];

  const httpSql = parseHttpSql(env, problems);

  // Exactly one transport. The HTTP endpoint takes precedence when both are
  // present, because the connection string is the one likely to be inherited
  // from an ambient `DATABASE_URL` the operator did not mean for us.
  const databaseUrl = env['QUEUE_DOCTOR_DATABASE_URL'] ?? env['DATABASE_URL'] ?? '';
  if (httpSql === null && databaseUrl.trim() === '') {
    problems.push(
      'QUEUE_DOCTOR_DATABASE_URL (or DATABASE_URL) is required — the Postgres database the queue runs in. Alternatively set QUEUE_DOCTOR_HTTP_SQL_URL + QUEUE_DOCTOR_HTTP_SQL_TOKEN to query through a read-only SQL endpoint.',
    );
  }

  const rawBackend = env['QUEUE_DOCTOR_BACKEND']?.trim().toLowerCase();
  let backend: Backend = DEFAULT_BACKEND;
  if (rawBackend !== undefined && rawBackend !== '') {
    if ((BACKENDS as readonly string[]).includes(rawBackend)) {
      backend = rawBackend as Backend;
    } else {
      problems.push(
        `QUEUE_DOCTOR_BACKEND must be one of ${BACKENDS.join('|')} (got ${JSON.stringify(rawBackend)})`,
      );
    }
  }

  // The schema default follows the backend, so switching backends does not
  // also require remembering to change the schema.
  const schema = env['QUEUE_DOCTOR_SCHEMA']?.trim() || DEFAULT_SCHEMA_FOR[backend];
  if (!isValidIdentifier(schema)) {
    problems.push(
      `QUEUE_DOCTOR_SCHEMA must be a plain SQL identifier of at most ${MAX_IDENTIFIER_BYTES} bytes (got ${JSON.stringify(schema)})`,
    );
  }

  const statementTimeoutMs = parseBoundedInt(
    env['QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS'],
    DEFAULT_STATEMENT_TIMEOUT_MS,
    { min: 100, max: 120_000, name: 'QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS' },
    problems,
  );

  const maxRows = parseBoundedInt(
    env['QUEUE_DOCTOR_MAX_ROWS'],
    DEFAULT_MAX_ROWS,
    { min: 1, max: 10_000, name: 'QUEUE_DOCTOR_MAX_ROWS' },
    problems,
  );

  const rawLogLevel = env['QUEUE_DOCTOR_LOG_LEVEL']?.trim().toLowerCase();
  let logLevel: LogLevel = DEFAULT_LOG_LEVEL;
  if (rawLogLevel !== undefined && rawLogLevel !== '') {
    if (isLogLevel(rawLogLevel)) {
      logLevel = rawLogLevel;
    } else {
      problems.push(
        `QUEUE_DOCTOR_LOG_LEVEL must be one of debug|info|warn|error|silent (got ${JSON.stringify(rawLogLevel)})`,
      );
    }
  }

  const { thresholds, overridden: overriddenThresholds } = parseThresholds(
    env['QUEUE_DOCTOR_THRESHOLDS'],
    problems,
  );

  const axiom = parseAxiom(env, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    backend,
    databaseUrl: httpSql === null ? databaseUrl : '',
    httpSql,
    schema,
    statementTimeoutMs,
    maxRows,
    logLevel,
    thresholds,
    overriddenThresholds,
    axiom,
  };
}

/**
 * All-or-nothing, and for the same reason as Axiom: a URL without a token
 * would fail on every call with a 401, and reporting that as a configuration
 * problem at startup beats discovering it one tool call at a time.
 */
function parseHttpSql(env: EnvLike, problems: string[]): HttpSqlEndpointConfig | null {
  const url = env['QUEUE_DOCTOR_HTTP_SQL_URL']?.trim() ?? '';
  const token = env['QUEUE_DOCTOR_HTTP_SQL_TOKEN']?.trim() ?? '';

  if (url === '' && token === '') return null;

  if (url === '' || token === '') {
    problems.push(
      `HTTP SQL transport is partially configured — also set ${
        url === '' ? 'QUEUE_DOCTOR_HTTP_SQL_URL' : 'QUEUE_DOCTOR_HTTP_SQL_TOKEN'
      } (or unset both to connect to Postgres directly)`,
    );
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    problems.push(`QUEUE_DOCTOR_HTTP_SQL_URL must be an absolute URL (got ${JSON.stringify(url)})`);
    return null;
  }

  // The token is a bearer credential; over plain HTTP it is readable by
  // anything on the path. Loopback is exempt because that is how you test.
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !isLoopback) {
    problems.push(
      `QUEUE_DOCTOR_HTTP_SQL_URL must use https (got ${parsed.protocol}//) — the bearer token would otherwise cross the network in the clear`,
    );
    return null;
  }

  return { url, token };
}

/**
 * Axiom is all-or-nothing: a half-configured backend is reported as a
 * configuration error rather than silently ignored, because "no logs" would
 * otherwise be indistinguishable from "logs you forgot to finish wiring up".
 */
function parseAxiom(env: EnvLike, problems: string[]): AxiomConfig | null {
  const token = env['QUEUE_DOCTOR_AXIOM_TOKEN']?.trim() ?? '';
  const dataset = env['QUEUE_DOCTOR_AXIOM_DATASET']?.trim() ?? '';
  const orgId = env['QUEUE_DOCTOR_AXIOM_ORG_ID']?.trim() ?? '';

  if (token === '' && dataset === '' && orgId === '') return null;

  const missing: string[] = [];
  if (token === '') missing.push('QUEUE_DOCTOR_AXIOM_TOKEN');
  if (dataset === '') missing.push('QUEUE_DOCTOR_AXIOM_DATASET');
  if (orgId === '') missing.push('QUEUE_DOCTOR_AXIOM_ORG_ID');

  if (missing.length > 0) {
    problems.push(
      `Axiom log correlation is partially configured — also set ${missing.join(', ')} (or unset them all to disable it)`,
    );
    return null;
  }

  return {
    token,
    dataset,
    orgId,
    queueField: env['QUEUE_DOCTOR_AXIOM_QUEUE_FIELD']?.trim() || 'job',
  };
}
