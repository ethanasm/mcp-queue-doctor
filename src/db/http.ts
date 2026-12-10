import {
  QueueDoctorDbError,
  QueryTimeoutError,
  RateLimitedError,
  TransportAuthError,
  TransportError,
  WriteAttemptedError,
} from './errors.js';
import {
  SESSION_CONTROL_STATEMENTS,
  type ClientPool,
  type QueryableClient,
} from './readonly.js';

/**
 * A `ClientPool` that runs SQL over HTTPS against a read-only SQL endpoint
 * instead of a Postgres connection.
 *
 * This exists for the case where the queue's database is deliberately
 * unreachable — bound to loopback on a host with no port forwarding — but the
 * application in front of it is reachable. Rather than opening the database to
 * the network so a diagnostic can connect, the diagnostic speaks to a door
 * that is already open, already authenticated, and already read-only.
 *
 * The safety properties move server-side, and that is an improvement rather
 * than a compromise: the far end runs its own `BEGIN READ ONLY` transaction,
 * enforces its own `statement_timeout`, caps rows, rate-limits, and can be
 * backed by a role with narrower grants than the application's own. None of
 * those depend on this file being correct. What this transport must get right
 * is comparatively small — don't forward transaction control, don't lose the
 * truncation flag, and don't flatten a structured error into a generic one.
 *
 * Expected contract (matches showbook's `POST /api/admin/sql`):
 *
 *   -->  { "query": "select 1 where $1", "params": [true] }
 *   <--  { "rows": [...], "rowCount": 1, "truncated": false, "elapsedMs": 3 }
 *   <--  { "error": "timeout" }                                  504
 *   <--  { "error": "rate_limited" }        retry-after: 60       429
 *   <--  { "error": "query_rejected", "details": "..." }          422
 *   <--  { "error": "unauthorized" }                              401
 */

export interface HttpSqlConfig {
  /** Absolute URL of the SQL endpoint. */
  readonly url: string;
  /** Bearer token presented on every request. */
  readonly token: string;
  /** Wall-clock budget for a single request, including connect time. */
  readonly requestTimeoutMs: number;
}

/** Injectable so tests can drive the executor without a network. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

interface SqlEndpointSuccess {
  rows: unknown[];
  truncated?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Turn the endpoint's error envelope back into the same typed errors a direct
 * Postgres connection would have produced, so every caller upstream of the
 * transport — rules, tools, log correlation — behaves identically on both.
 *
 * `mapPostgresError` passes `QueueDoctorDbError` instances through untouched,
 * which is what keeps these from being re-wrapped into something vaguer on the
 * way out of `ReadOnlyDb`.
 */
function errorForResponse(status: number, body: unknown, retryAfter: string | null): Error {
  const envelope = isRecord(body) ? body : {};
  const kind = readString(envelope['error']) ?? `http_${status}`;
  const details = readString(envelope['details']);
  const suffix = details === undefined ? '' : `: ${details}`;

  switch (status) {
    case 401:
    case 403:
      return new TransportAuthError(
        `SQL endpoint rejected our credentials (${status}) — check QUEUE_DOCTOR_HTTP_SQL_TOKEN${suffix}`,
        { code: kind },
      );
    case 429: {
      const seconds = retryAfter === null ? undefined : Number(retryAfter);
      const parsed = seconds !== undefined && Number.isFinite(seconds) ? seconds : undefined;
      return new RateLimitedError(
        `SQL endpoint rate-limited this client${
          parsed === undefined ? '' : ` — retry in ${parsed}s`
        }. A full diagnose issues roughly a dozen queries; run fewer, or raise the endpoint's limit.`,
        { code: kind, retryAfterSeconds: parsed },
      );
    }
    case 504:
      return new QueryTimeoutError(
        `SQL endpoint reported the query exceeded its statement_timeout${suffix}. That limit is set by the endpoint, not by QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS — narrow the window instead.`,
        { code: kind },
      );
    case 422:
      // The endpoint refuses non-SELECT verbs and rejects writes at the
      // engine. Either way this server sent something it should never send.
      return new WriteAttemptedError(
        `SQL endpoint refused the statement${suffix}`,
        { code: kind, detail: details },
      );
    default:
      return new QueueDoctorDbError(`SQL endpoint returned ${status} (${kind})${suffix}`, {
        code: kind,
        detail: details,
      });
  }
}

class HttpSqlClient implements QueryableClient {
  readonly #config: HttpSqlConfig;
  readonly #fetch: FetchLike;
  /**
   * Aborts this client's in-flight request. One client per `connect()`, so a
   * cancel stops only the query it was meant for. The endpoint's own
   * statement_timeout still bounds the far end, which cannot be reached.
   */
  readonly #cancelled = new AbortController();

  constructor(config: HttpSqlConfig, fetchImpl: FetchLike) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  async query(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<{ rows: unknown[]; truncated?: boolean }> {
    // BEGIN / ROLLBACK / set_config are how ReadOnlyDb shapes a session it
    // owns. Here it owns no session: the endpoint opens and discards its own
    // read-only transaction around each request. Forwarding them would be a
    // guaranteed 422 (the verb allowlist rejects BEGIN) for no benefit.
    if (SESSION_CONTROL_STATEMENTS.has(text)) return { rows: [] };

    let response: Response;
    try {
      response = await this.#fetch(this.#config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#config.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: text, params: values }),
        signal: AbortSignal.any([
          AbortSignal.timeout(this.#config.requestTimeoutMs),
          this.#cancelled.signal,
        ]),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new TransportError(
        `could not reach the SQL endpoint at ${this.#config.url}: ${reason}`,
        { cause: err },
      );
    }

    const raw = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      // A proxy or auth gateway in front of the app answers with HTML, and an
      // unparsed blob of it is not a useful error message.
      throw new TransportError(
        `SQL endpoint returned ${response.status} with a non-JSON body: ${raw.slice(0, 200)}`,
      );
    }

    if (!response.ok) {
      throw errorForResponse(response.status, body, response.headers.get('retry-after'));
    }

    if (!isRecord(body) || !Array.isArray(body['rows'])) {
      throw new TransportError(
        'SQL endpoint returned 200 without a `rows` array — is this really a SQL endpoint?',
      );
    }

    const result: SqlEndpointSuccess = { rows: body['rows'] };
    if (body['truncated'] === true) result.truncated = true;
    return result;
  }

  release(): void {
    // Nothing to return to a pool: each query is an independent request.
  }

  abortInFlight(): void {
    this.#cancelled.abort();
  }
}

/**
 * There is no connection to pool, so this is a pool in interface only. Keeping
 * the shape lets `ReadOnlyDb` stay unaware of which transport it is driving.
 */
export class HttpSqlPool implements ClientPool {
  readonly #config: HttpSqlConfig;
  readonly #fetch: FetchLike;

  constructor(config: HttpSqlConfig, fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  connect(): Promise<QueryableClient> {
    // A fresh client per query costs one small object and keeps a cancel from
    // reaching any query but its own.
    return Promise.resolve(new HttpSqlClient(this.#config, this.#fetch));
  }

  end(): Promise<void> {
    return Promise.resolve();
  }
}
