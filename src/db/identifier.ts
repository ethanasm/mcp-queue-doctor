/**
 * SQL identifier handling.
 *
 * Table and column names cannot be bind parameters, so every identifier that
 * reaches SQL passes through here. Names come from two places — the operator's
 * `QUEUE_DOCTOR_SCHEMA` and the dialect table — and both are validated against
 * the same grammar so neither can carry SQL.
 */

/** Postgres identifiers are at most 63 bytes and, unquoted, match this shape. */
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;

export function isValidIdentifier(value: string): boolean {
  return IDENTIFIER_RE.test(value) && Buffer.byteLength(value, 'utf8') <= MAX_IDENTIFIER_BYTES;
}

/**
 * Quote an identifier for interpolation into SQL. Throws rather than escaping
 * anything exotic: every identifier this server emits is either operator
 * configuration that should be a plain name, or a constant from the dialect
 * table. A value that fails this check is a bug or an attack, and neither is
 * worth quoting around.
 */
export function quoteIdentifier(value: string): string {
  if (!isValidIdentifier(value)) {
    throw new Error(`Refusing to quote unsafe SQL identifier: ${JSON.stringify(value)}`);
  }
  return `"${value}"`;
}

/** Fully-qualified, quoted relation name. */
export function qualify(schema: string, relation: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(relation)}`;
}

/**
 * Postgres returns `bigint`, `numeric`, and `extract(...)` results as strings
 * to avoid precision loss. Every count this server reads is small enough for a
 * JS number, so coerce at the boundary rather than leaking strings into
 * arithmetic — a silent `"3" + 1 === "31"` in a threshold comparison is the
 * kind of bug that makes a diagnosis quietly wrong.
 */
export function asInt(value: unknown, fallback = 0): number {
  return asIntOrNull(value) ?? fallback;
}

/** Same coercion, but preserving "absent" as null rather than collapsing to 0. */
export function asIntOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  const text = asStringOrNull(value);
  if (text === null) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

/**
 * Coerce a driver value to a string, but only for types where that is
 * meaningful. A jsonb column arrives as an object, and `String(obj)` would
 * quietly produce "[object Object]" — a value that looks like data in a report
 * and is not.
 */
export function asStringOrNull(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

export function asString(value: unknown, fallback = ''): string {
  return asStringOrNull(value) ?? fallback;
}

export function asIsoOrNull(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const text = asStringOrNull(value);
  if (text === null) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
