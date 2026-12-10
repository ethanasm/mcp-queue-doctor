/**
 * Token accounting. Both backends report the same fields; only the API
 * backend reports dollars, because runs through Claude Code on a subscription
 * are not billed per token.
 */

/** Claude Opus 5.5 list prices, USD per million tokens (first-party API). */
export const PRICES = {
  model: 'claude-opus-5-5',
  inputPerMTok: 4,
  outputPerMTok: 20,
  cacheReadPerMTok: 0.2,
  /** 5-minute cache writes, 1.25x input. */
  cacheWritePerMTok: 5,
} as const;

export interface Usage {
  /** Model turns: API requests on the API backend, `num_turns` under Claude Code. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function emptyUsage(): Usage {
  return { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function mergeUsage(...parts: readonly Usage[]): Usage {
  const total = emptyUsage();
  for (const part of parts) {
    total.turns += part.turns;
    total.inputTokens += part.inputTokens;
    total.outputTokens += part.outputTokens;
    total.cacheReadTokens += part.cacheReadTokens;
    total.cacheWriteTokens += part.cacheWriteTokens;
  }
  return total;
}

/** Every input token the model read, cached or not. */
export function totalInput(usage: Usage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

export function costUsd(usage: Usage): number {
  return (
    (usage.inputTokens * PRICES.inputPerMTok +
      usage.outputTokens * PRICES.outputPerMTok +
      usage.cacheReadTokens * PRICES.cacheReadPerMTok +
      usage.cacheWriteTokens * PRICES.cacheWritePerMTok) /
    1_000_000
  );
}

export function formatUsage(usage: Usage, withCost: boolean): string {
  const k = (n: number): string => `${(n / 1000).toFixed(1)}k`;
  const base =
    `${usage.turns} turns, input ${k(totalInput(usage))} (cache-read ${k(usage.cacheReadTokens)}, ` +
    `cache-write ${k(usage.cacheWriteTokens)}), output ${k(usage.outputTokens)}`;
  return withCost ? `${base}, $${costUsd(usage).toFixed(3)}` : base;
}
