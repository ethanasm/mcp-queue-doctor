import { DEFAULT_THRESHOLDS, type RuleThresholds } from './types.js';

/**
 * Operator overrides for the rule thresholds.
 *
 * The defaults are tuned to one production queue — the showbook health check
 * these rules were extracted from. That is a reasonable starting point and a
 * poor universal answer: a queue that legitimately fails 50 times an hour
 * against a flaky upstream should not be told it has a retry storm every time
 * anyone asks. Without a way to change them, the only recourse on a
 * differently-shaped queue is to stop believing the tool.
 *
 * Overrides arrive as JSON in one environment variable rather than a file,
 * because MCP servers are configured through the `env` block of a client's
 * config — an operator editing `.mcp.json` can set this, whereas a file path
 * means shipping a file to wherever the server happens to run.
 *
 * Unknown keys are an error, not a shrug. A typo'd threshold that is silently
 * ignored leaves someone convinced they have tuned a rule that is still
 * running on the default.
 */

interface Bound {
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
}

/**
 * Accepted range per threshold. The bounds are deliberately wide — this exists
 * to catch nonsense (a share of 50, a negative count), not to second-guess an
 * operator who knows their queue better than these defaults do.
 */
const BOUNDS: Record<keyof RuleThresholds, Bound> = {
  stormMinFailures: { min: 1, max: 1_000_000, integer: true },
  stormDominantShare: { min: 0, max: 1, integer: false },
  stormPeakPerMinute: { min: 1, max: 1_000_000, integer: true },
  stormCriticalFailures: { min: 1, max: 1_000_000, integer: true },
  expiryProximity: { min: 0, max: 1, integer: false },
  expiryMinJobs: { min: 1, max: 1_000_000, integer: true },
  heartbeatMissedMultiplier: { min: 1, max: 1_000, integer: false },
  missedScheduleCriticalSeconds: { min: 1, max: 31_536_000, integer: true },
  retentionMismatchMin: { min: 1, max: 1_000_000, integer: true },
  duplicateTickMin: { min: 1, max: 1_000_000, integer: true },
  idleQueueSeconds: { min: 60, max: 31_536_000, integer: true },
  correlatedLogSample: { min: 0, max: 100, integer: true },
};

const KNOWN_KEYS = Object.keys(BOUNDS) as (keyof RuleThresholds)[];

export interface ThresholdParseResult {
  readonly thresholds: RuleThresholds;
  /** Keys the operator actually set, so `server_info` can report them. */
  readonly overridden: readonly (keyof RuleThresholds)[];
}

/**
 * Parse the override JSON, merging over the defaults.
 *
 * Problems are appended to `problems` rather than thrown so a misconfigured
 * server reports every mistake at once at startup, matching how the rest of
 * the configuration is validated.
 */
export function parseThresholds(raw: string | undefined, problems: string[]): ThresholdParseResult {
  const text = raw?.trim() ?? '';
  if (text === '') return { thresholds: DEFAULT_THRESHOLDS, overridden: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    problems.push(
      `QUEUE_DOCTOR_THRESHOLDS must be a JSON object (${err instanceof Error ? err.message : 'parse failed'})`,
    );
    return { thresholds: DEFAULT_THRESHOLDS, overridden: [] };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    problems.push('QUEUE_DOCTOR_THRESHOLDS must be a JSON object, e.g. {"stormMinFailures":50}');
    return { thresholds: DEFAULT_THRESHOLDS, overridden: [] };
  }

  const input = parsed as Record<string, unknown>;
  const merged: Record<string, number> = { ...DEFAULT_THRESHOLDS };
  const overridden: (keyof RuleThresholds)[] = [];

  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(BOUNDS, key)) {
      problems.push(
        `QUEUE_DOCTOR_THRESHOLDS has unknown key ${JSON.stringify(key)}. Valid keys: ${KNOWN_KEYS.join(', ')}`,
      );
      continue;
    }
    const bound = BOUNDS[key as keyof RuleThresholds];

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      problems.push(`QUEUE_DOCTOR_THRESHOLDS.${key} must be a finite number`);
      continue;
    }
    if (bound.integer && !Number.isInteger(value)) {
      problems.push(`QUEUE_DOCTOR_THRESHOLDS.${key} must be an integer (got ${value})`);
      continue;
    }
    if (value < bound.min || value > bound.max) {
      problems.push(
        `QUEUE_DOCTOR_THRESHOLDS.${key} must be between ${bound.min} and ${bound.max} (got ${value})`,
      );
      continue;
    }

    merged[key] = value;
    overridden.push(key as keyof RuleThresholds);
  }

  return { thresholds: merged as unknown as RuleThresholds, overridden };
}

export { KNOWN_KEYS as THRESHOLD_KEYS };
