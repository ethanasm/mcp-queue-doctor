import type Anthropic from '@anthropic-ai/sdk';

/**
 * Claude Opus 5.5 list prices, USD per million tokens (first-party API).
 * Cache writes use the 5-minute TTL rate, 1.25x input.
 */
export const PRICES = {
  model: 'claude-opus-5-5',
  inputPerMTok: 4,
  outputPerMTok: 20,
  cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 5,
} as const;

export interface Usage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function emptyUsage(): Usage {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(total: Usage, usage: Anthropic.Usage): void {
  total.requests += 1;
  total.inputTokens += usage.input_tokens;
  total.outputTokens += usage.output_tokens;
  total.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
  total.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0;
}

export function mergeUsage(...parts: readonly Usage[]): Usage {
  const total = emptyUsage();
  for (const part of parts) {
    total.requests += part.requests;
    total.inputTokens += part.inputTokens;
    total.outputTokens += part.outputTokens;
    total.cacheReadTokens += part.cacheReadTokens;
    total.cacheWriteTokens += part.cacheWriteTokens;
  }
  return total;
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

export function formatUsage(usage: Usage): string {
  const k = (n: number): string => `${(n / 1000).toFixed(1)}k`;
  return (
    `${usage.requests} req, in ${k(usage.inputTokens)} + cache-read ${k(usage.cacheReadTokens)} + ` +
    `cache-write ${k(usage.cacheWriteTokens)}, out ${k(usage.outputTokens)}, $${costUsd(usage).toFixed(3)}`
  );
}
