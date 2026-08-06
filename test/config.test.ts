import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  DEFAULT_MAX_ROWS,
  DEFAULT_SCHEMA,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  isValidIdentifier,
  loadConfig,
  quoteIdentifier,
} from '../src/config.js';

const DB_URL = 'postgres://user:pw@localhost:5432/app';

describe('loadConfig', () => {
  it('applies defaults when only a database URL is set', () => {
    const config = loadConfig({ DATABASE_URL: DB_URL });

    expect(config.databaseUrl).toBe(DB_URL);
    expect(config.schema).toBe(DEFAULT_SCHEMA);
    expect(config.statementTimeoutMs).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(config.maxRows).toBe(DEFAULT_MAX_ROWS);
    expect(config.logLevel).toBe('info');
  });

  it('prefers the namespaced database URL over the generic one', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_DATABASE_URL: 'postgres://other/db',
    });

    expect(config.databaseUrl).toBe('postgres://other/db');
  });

  it('requires a database URL', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it('reports every problem at once rather than the first', () => {
    try {
      loadConfig({ QUEUE_DOCTOR_SCHEMA: 'bad-schema', QUEUE_DOCTOR_MAX_ROWS: 'lots' });
      expect.unreachable('expected ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const problems = (err as ConfigError).problems;
      expect(problems).toHaveLength(3);
      expect(problems.join('\n')).toMatch(/DATABASE_URL/);
      expect(problems.join('\n')).toMatch(/QUEUE_DOCTOR_SCHEMA/);
      expect(problems.join('\n')).toMatch(/QUEUE_DOCTOR_MAX_ROWS/);
    }
  });

  it('rejects a schema name that is not a plain identifier', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_SCHEMA: 'pgboss; drop table job' }),
    ).toThrow(ConfigError);
  });

  it('rejects out-of-range numeric settings', () => {
    expect(() => loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_MAX_ROWS: '0' })).toThrow(
      ConfigError,
    );
    expect(() =>
      loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS: '99' }),
    ).toThrow(ConfigError);
  });

  it('rejects a non-integer numeric setting', () => {
    expect(() => loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_MAX_ROWS: '10.5' })).toThrow(
      ConfigError,
    );
  });

  it('accepts valid overrides', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_SCHEMA: 'jobs_v2',
      QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS: '2500',
      QUEUE_DOCTOR_MAX_ROWS: '25',
      QUEUE_DOCTOR_LOG_LEVEL: 'DEBUG',
    });

    expect(config.schema).toBe('jobs_v2');
    expect(config.statementTimeoutMs).toBe(2500);
    expect(config.maxRows).toBe(25);
    expect(config.logLevel).toBe('debug');
  });

  it('rejects an unknown log level', () => {
    expect(() => loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_LOG_LEVEL: 'chatty' })).toThrow(
      ConfigError,
    );
  });
});

describe('threshold overrides', () => {
  it('defaults with nothing set, and reports nothing as overridden', () => {
    const config = loadConfig({ DATABASE_URL: DB_URL });
    expect(config.thresholds.stormMinFailures).toBe(20);
    expect(config.overriddenThresholds).toEqual([]);
  });

  it('applies a partial override and records which keys the operator set', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_THRESHOLDS: '{"stormMinFailures":75,"idleQueueSeconds":2592000}',
    });

    expect(config.thresholds.stormMinFailures).toBe(75);
    expect(config.thresholds.idleQueueSeconds).toBe(2592000);
    expect(config.thresholds.stormPeakPerMinute).toBe(5);
    expect([...config.overriddenThresholds].sort()).toEqual([
      'idleQueueSeconds',
      'stormMinFailures',
    ]);
  });

  it('fails startup on a bad override rather than silently using the default', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: DB_URL, QUEUE_DOCTOR_THRESHOLDS: '{"typo":1}' }),
    ).toThrow(ConfigError);
  });

  it('reports threshold problems alongside every other config problem', () => {
    try {
      loadConfig({
        QUEUE_DOCTOR_SCHEMA: 'bad schema',
        QUEUE_DOCTOR_THRESHOLDS: '{"typo":1}',
      });
      expect.unreachable('expected a ConfigError');
    } catch (err) {
      const problems = (err as ConfigError).problems;
      // database url + schema + threshold, all at once
      expect(problems.length).toBeGreaterThanOrEqual(3);
      expect(problems.join('\n')).toMatch(/typo/);
    }
  });
});

describe('HTTP SQL transport configuration', () => {
  const HTTP_URL = 'https://app.example/api/admin/sql';

  it('is absent unless configured', () => {
    expect(loadConfig({ DATABASE_URL: DB_URL }).httpSql).toBeNull();
  });

  it('needs no database URL, because it is the alternative to one', () => {
    const config = loadConfig({
      QUEUE_DOCTOR_HTTP_SQL_URL: HTTP_URL,
      QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok',
    });

    expect(config.httpSql).toEqual({ url: HTTP_URL, token: 'tok' });
    expect(config.databaseUrl).toBe('');
  });

  it('wins over an ambient DATABASE_URL rather than silently ignoring itself', () => {
    const config = loadConfig({
      DATABASE_URL: DB_URL,
      QUEUE_DOCTOR_HTTP_SQL_URL: HTTP_URL,
      QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok',
    });

    expect(config.httpSql?.url).toBe(HTTP_URL);
    // Cleared, so nothing downstream can accidentally open a socket to a
    // database the operator did not mean to point us at.
    expect(config.databaseUrl).toBe('');
  });

  it.each([
    ['QUEUE_DOCTOR_HTTP_SQL_URL', { QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok' }],
    ['QUEUE_DOCTOR_HTTP_SQL_TOKEN', { QUEUE_DOCTOR_HTTP_SQL_URL: HTTP_URL }],
  ])('reports a half-configured transport, naming %s', (missing, env) => {
    expect(() => loadConfig(env)).toThrow(new RegExp(missing));
  });

  it('refuses to send a bearer token over plaintext http', () => {
    expect(() =>
      loadConfig({
        QUEUE_DOCTOR_HTTP_SQL_URL: 'http://app.example/api/admin/sql',
        QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok',
      }),
    ).toThrow(/must use https/);
  });

  it('allows plaintext on loopback, which is how you test a tunnel', () => {
    const config = loadConfig({
      QUEUE_DOCTOR_HTTP_SQL_URL: 'http://localhost:3002/api/admin/sql',
      QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok',
    });

    expect(config.httpSql?.url).toBe('http://localhost:3002/api/admin/sql');
  });

  it('rejects a URL that is not absolute', () => {
    expect(() =>
      loadConfig({
        QUEUE_DOCTOR_HTTP_SQL_URL: '/api/admin/sql',
        QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'tok',
      }),
    ).toThrow(/absolute URL/);
  });
});

describe('identifier handling', () => {
  it('accepts ordinary identifiers', () => {
    expect(isValidIdentifier('pgboss')).toBe(true);
    expect(isValidIdentifier('_private')).toBe(true);
    expect(isValidIdentifier('jobs_v2')).toBe(true);
  });

  it('rejects identifiers that could carry SQL', () => {
    for (const bad of ['pg boss', 'pgboss;', '"pgboss"', 'pg-boss', '1jobs', '']) {
      expect(isValidIdentifier(bad)).toBe(false);
    }
  });

  it('rejects identifiers over the Postgres 63-byte limit', () => {
    expect(isValidIdentifier('a'.repeat(63))).toBe(true);
    expect(isValidIdentifier('a'.repeat(64))).toBe(false);
  });

  it('quotes a valid identifier and refuses an invalid one', () => {
    expect(quoteIdentifier('pgboss')).toBe('"pgboss"');
    expect(() => quoteIdentifier('pgboss; drop table job')).toThrow(/unsafe SQL identifier/);
  });
});
