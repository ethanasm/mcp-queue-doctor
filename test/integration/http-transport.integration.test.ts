import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';
import { createReadOnlyDb } from '../../src/db/pool.js';
import type { ReadOnlyDb } from '../../src/db/readonly.js';
import { collectSnapshot, diagnose } from '../../src/diagnose/engine.js';
import { PgBossAdapter } from '../../src/pgboss/adapter.js';
import { installPgBossSchema } from './pgboss-fixture.js';

/**
 * The HTTP transport against a real Postgres, through a stand-in for the
 * read-only SQL endpoint.
 *
 * The unit tests drive the transport with a fake `fetch`, which proves it
 * shapes requests and maps errors correctly but cannot prove the requests are
 * *acceptable* — a fake fetch answers whatever it is told to. That gap was not
 * hypothetical: the first live run failed because the adapter binds an array
 * for `name = any($1)` and the endpoint's parameter validator refused arrays.
 * Unit tests on both sides were green throughout.
 *
 * So this shim deliberately enforces the same contract the real endpoint does
 * — scalar or one-level-array parameters, single statement, read-only
 * transaction, row cap — and then runs a full `diagnose` through it. Anything
 * a future adapter sends that the endpoint would reject fails here instead of
 * in production.
 */
const DATABASE_URL = process.env['QUEUE_DOCTOR_TEST_DATABASE_URL'];
const TOKEN = 'x'.repeat(64);
/**
 * The suite installs the schema it reads. Pointing the adapter at a default
 * `pgboss` this file never created passed only where an earlier run had left
 * one behind — green on a long-lived developer database, red on CI's fresh one
 * from the day it landed.
 */
const SCHEMA = 'qd_it_http';

const describeIfConfigured = DATABASE_URL === undefined ? describe.skip : describe;

type Scalar = string | number | boolean | null;

function isScalar(value: unknown): value is Scalar {
  return (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/** Mirrors showbook's `validateAdminParams`. Deliberately strict. */
function validateParams(input: unknown): { ok: true; params: unknown[] } | { ok: false; reason: string } {
  if (input === undefined || input === null) return { ok: true, params: [] };
  if (!Array.isArray(input)) return { ok: false, reason: 'params must be an array' };

  for (let i = 0; i < input.length; i++) {
    const value: unknown = input[i];
    if (Array.isArray(value)) {
      for (let j = 0; j < value.length; j++) {
        if (!isScalar(value[j])) {
          return { ok: false, reason: `params[${i}][${j}] must be a scalar` };
        }
        // Booleans inside an array are refused by the reference endpoint
        // because postgres-js mis-binds them (it declares the array with the
        // element OID, then applies the scalar serializer). Mirrored here so
        // an adapter that starts sending one fails in CI rather than getting a
        // silently wrong answer from a real deployment.
        if (typeof value[j] === 'boolean') {
          return { ok: false, reason: `params[${i}][${j}] must not be a boolean` };
        }
      }
      continue;
    }
    if (!isScalar(value)) return { ok: false, reason: `params[${i}] must be a scalar` };
  }
  return { ok: true, params: input as unknown[] };
}

const ALLOWED_VERBS = new Set(['SELECT', 'EXPLAIN', 'WITH', 'SHOW', 'TABLE', 'VALUES']);

describeIfConfigured('HTTP SQL transport (integration)', () => {
  let server: Server;
  let endpoint: string;
  let db: ReadOnlyDb;
  /** Every request the transport made, so the assertions can inspect them. */
  const seen: Array<{ query: string; params: unknown }> = [];

  beforeAll(async () => {
    await installPgBossSchema({ alias: 'pgboss12', schema: SCHEMA, databaseUrl: DATABASE_URL! });

    const { Pool } = (await import('pg')).default;
    const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const reply = (status: number, body: unknown): void => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };

          if (req.headers.authorization !== `Bearer ${TOKEN}`) {
            return reply(401, { error: 'unauthorized' });
          }

          const body = JSON.parse(Buffer.concat(chunks).toString()) as {
            query?: unknown;
            params?: unknown;
          };
          const query = typeof body.query === 'string' ? body.query : '';
          seen.push({ query, params: body.params });

          const verb = /^\s*([A-Za-z]+)/.exec(query)?.[1]?.toUpperCase() ?? '';
          if (!ALLOWED_VERBS.has(verb)) {
            return reply(422, { error: 'query_rejected', details: `verb "${verb}" not allowed` });
          }
          const trimmed = query.replace(/\s+$/, '');
          const semi = trimmed.indexOf(';');
          if (semi !== -1 && semi !== trimmed.length - 1) {
            return reply(422, { error: 'query_rejected', details: 'multiple statements' });
          }

          const params = validateParams(body.params);
          if (!params.ok) {
            return reply(422, { error: 'query_rejected', details: params.reason });
          }

          const client = await pool.connect();
          try {
            await client.query('BEGIN READ ONLY');
            await client.query('SET LOCAL statement_timeout = 3000');
            const result = await client.query(query, params.params);
            const truncated = result.rows.length > 1000;
            reply(200, {
              rows: truncated ? result.rows.slice(0, 1000) : result.rows,
              rowCount: Math.min(result.rows.length, 1000),
              truncated,
              elapsedMs: 0,
            });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === '57014') return reply(504, { error: 'timeout' });
            if (code === '25006' || code === '42501') {
              return reply(422, { error: 'query_rejected', details: 'read-only' });
            }
            reply(500, { error: 'server_error', details: (err as Error).message });
          } finally {
            await client.query('ROLLBACK').catch(() => undefined);
            client.release();
          }
        })();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${port}/api/admin/sql`;

    db = createReadOnlyDb(
      loadConfig({
        QUEUE_DOCTOR_HTTP_SQL_URL: endpoint,
        QUEUE_DOCTOR_HTTP_SQL_TOKEN: TOKEN,
        QUEUE_DOCTOR_LOG_LEVEL: 'silent',
      }),
    );
  }, 180_000);

  afterAll(async () => {
    await db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs a full diagnose through the endpoint', async () => {
    const adapter = new PgBossAdapter(db, SCHEMA);

    const snapshot = await collectSnapshot(adapter, {
      windowSeconds: 86_400,
      stuckAfterSeconds: 7_200,
    });
    const { findings } = diagnose(snapshot);

    expect(snapshot.probe.backend).toBe('pg-boss');
    // A schema the transport could not read would still satisfy the
    // assertions below, so state plainly that it read a real one.
    expect(snapshot.probe.supported).toBe(true);
    expect(Array.isArray(findings)).toBe(true);
    // The point of the suite: every query the engine needs, over HTTP, none
    // refused by the endpoint's guards.
    expect(seen.length).toBeGreaterThan(5);
  }, 60_000);

  it('sends only parameter shapes the endpoint accepts', () => {
    for (const { query, params } of seen) {
      const verdict = validateParams(params);
      expect(verdict.ok, `refused for ${query.slice(0, 80)}: ${verdict.ok ? '' : verdict.reason}`).toBe(
        true,
      );
    }
  });

  it('never asks the endpoint to run transaction control', () => {
    // ReadOnlyDb still issues BEGIN / ROLLBACK; the transport must absorb them,
    // since the endpoint owns its own transaction and would 422 on the verb.
    for (const { query } of seen) {
      expect(query).not.toMatch(/^\s*(BEGIN|ROLLBACK|COMMIT)\b/i);
      expect(query).not.toMatch(/set_config\('statement_timeout'/);
    }
  });

  it('surfaces a bad token as an auth failure rather than an empty result', async () => {
    const wrong = createReadOnlyDb(
      loadConfig({
        QUEUE_DOCTOR_HTTP_SQL_URL: endpoint,
        QUEUE_DOCTOR_HTTP_SQL_TOKEN: 'y'.repeat(64),
        QUEUE_DOCTOR_LOG_LEVEL: 'silent',
      }),
    );

    await expect(wrong.query('select 1')).rejects.toMatchObject({ name: 'TransportAuthError' });
    await wrong.close();
  });
});
