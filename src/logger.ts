/**
 * Structured logging for a stdio MCP server.
 *
 * The stdio transport owns **stdout** — it is the JSON-RPC channel. Anything
 * written there that isn't a protocol message corrupts the stream and the
 * client disconnects with a parse error. Every diagnostic therefore goes to
 * stderr, which MCP clients surface as server logs.
 *
 * This is why the codebase has no `console.log`: it is not a style rule, it is
 * a wire-protocol constraint.
 */

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/** Fields safe to attach to a log record. */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(bound: LogFields): Logger;
}

/**
 * Flatten an unknown thrown value into something JSON-serialisable without
 * enumerating every inherited property (the trap that inflates error payloads
 * for DOMException-like errors). Only the fields worth triaging on survive.
 */
export function serializeError(err: unknown): LogFields {
  if (err instanceof Error) {
    const out: LogFields = { name: err.name, message: err.message };
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') out['code'] = code;
    const detail = (err as { detail?: unknown }).detail;
    if (typeof detail === 'string') out['detail'] = detail;
    if (err.stack) out['stack'] = err.stack;
    if (err.cause !== undefined) out['cause'] = serializeError(err.cause);
    return out;
  }
  return { message: String(err) };
}

interface WritableLike {
  write(chunk: string): unknown;
}

class StderrLogger implements Logger {
  readonly #level: LogLevel;
  readonly #bound: LogFields;
  readonly #sink: WritableLike;

  constructor(level: LogLevel, bound: LogFields, sink: WritableLike) {
    this.#level = level;
    this.#bound = bound;
    this.#sink = sink;
  }

  debug(msg: string, fields?: LogFields): void {
    this.#emit('debug', msg, fields);
  }

  info(msg: string, fields?: LogFields): void {
    this.#emit('info', msg, fields);
  }

  warn(msg: string, fields?: LogFields): void {
    this.#emit('warn', msg, fields);
  }

  error(msg: string, fields?: LogFields): void {
    this.#emit('error', msg, fields);
  }

  child(bound: LogFields): Logger {
    return new StderrLogger(this.#level, { ...this.#bound, ...bound }, this.#sink);
  }

  #emit(level: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.#level]) return;
    const record = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...this.#bound,
      ...fields,
    };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      // A field held a circular reference. Losing context beats crashing the
      // server on a log call.
      line = JSON.stringify({ ts: record.ts, level, msg, logSerializationFailed: true });
    }
    this.#sink.write(`${line}\n`);
  }
}

export function createLogger(
  level: LogLevel,
  bound: LogFields = {},
  sink: WritableLike = process.stderr,
): Logger {
  return new StderrLogger(level, bound, sink);
}
