import type { CostBreakdown, TokenUsage } from "./types.js";

export interface ModelPricing {
  /** USD per 1,000,000 uncached input tokens */
  inputPerMillion: number;
  /** USD per 1,000,000 output tokens */
  outputPerMillion: number;
  /** USD per 1,000,000 cached input read tokens */
  cacheReadPerMillion: number;
  /** USD per 1,000,000 cache creation write tokens */
  cacheWritePerMillion: number;
}

/**
 * Per-million-token USD pricing table ordered from most specific prefix to least specific.
 */
const MODEL_PRICING_TABLE: Array<[string, ModelPricing]> = [
  // Anthropic Claude 5.x, 4.x & 3.x (most specific prefixes first)
  ["claude-opus-5-6", { inputPerMillion: 4.0, outputPerMillion: 20.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5.0 }],
  ["claude-opus-5-5", { inputPerMillion: 4.0, outputPerMillion: 20.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 5.0 }],
  ["claude-opus-5", { inputPerMillion: 5.0, outputPerMillion: 25.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25 }],
  ["claude-sonnet-5-6", { inputPerMillion: 2.0, outputPerMillion: 10.0, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5 }],
  ["claude-sonnet-5-5", { inputPerMillion: 2.0, outputPerMillion: 10.0, cacheReadPerMillion: 0.1, cacheWritePerMillion: 2.5 }],
  ["claude-opus-4-8", { inputPerMillion: 5.0, outputPerMillion: 25.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25 }],
  ["claude-opus-4-7", { inputPerMillion: 5.0, outputPerMillion: 25.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25 }],
  ["claude-opus-4-6", { inputPerMillion: 5.0, outputPerMillion: 25.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25 }],
  ["claude-opus-4-5", { inputPerMillion: 5.0, outputPerMillion: 25.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 6.25 }],
  ["claude-opus-4-1", { inputPerMillion: 15.0, outputPerMillion: 75.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75 }],
  ["claude-opus-4", { inputPerMillion: 15.0, outputPerMillion: 75.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75 }],
  ["claude-sonnet-4-6", { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 }],
  ["claude-sonnet-4-5", { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 }],
  ["claude-sonnet-4", { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 }],
  ["claude-3-7-sonnet", { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 }],
  ["claude-3-5-sonnet", { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 }],
  ["claude-haiku-4-5", { inputPerMillion: 1.0, outputPerMillion: 5.0, cacheReadPerMillion: 0.1, cacheWritePerMillion: 1.25 }],
  ["claude-3-5-haiku", { inputPerMillion: 0.8, outputPerMillion: 4.0, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1.0 }],
  ["claude-3-opus", { inputPerMillion: 15.0, outputPerMillion: 75.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75 }],
  ["claude-3-haiku", { inputPerMillion: 0.25, outputPerMillion: 1.25, cacheReadPerMillion: 0.03, cacheWritePerMillion: 0.3 }],

  // OpenAI GPT-5, GPT-4.1, GPT-4o, o-series, Codex
  ["gpt-5.2-codex", { inputPerMillion: 1.75, outputPerMillion: 14.0, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75 }],
  ["gpt-5.2", { inputPerMillion: 1.75, outputPerMillion: 14.0, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75 }],
  ["gpt-5-codex", { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25 }],
  ["gpt-5-mini", { inputPerMillion: 0.25, outputPerMillion: 2.0, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.25 }],
  ["gpt-5-nano", { inputPerMillion: 0.05, outputPerMillion: 0.4, cacheReadPerMillion: 0.005, cacheWritePerMillion: 0.05 }],
  ["gpt-5", { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25 }],
  ["gpt-4.1-mini", { inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.4 }],
  ["gpt-4.1-nano", { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.1 }],
  ["gpt-4.1", { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0 }],
  ["gpt-4o-mini", { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.15 }],
  ["gpt-4o", { inputPerMillion: 2.5, outputPerMillion: 10.0, cacheReadPerMillion: 1.25, cacheWritePerMillion: 2.5 }],
  ["o4-mini", { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275, cacheWritePerMillion: 1.1 }],
  ["o3-mini", { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.55, cacheWritePerMillion: 1.1 }],
  ["o3", { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0 }],
  ["codex-mini", { inputPerMillion: 1.5, outputPerMillion: 6.0, cacheReadPerMillion: 0.375, cacheWritePerMillion: 1.5 }],

  // Google Gemini
  ["gemini-3-pro", { inputPerMillion: 2.0, outputPerMillion: 12.0, cacheReadPerMillion: 0.2, cacheWritePerMillion: 2.0 }],
  ["gemini-3-flash", { inputPerMillion: 0.5, outputPerMillion: 3.0, cacheReadPerMillion: 0.05, cacheWritePerMillion: 0.5 }],
  ["gemini-2.5-pro", { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.31, cacheWritePerMillion: 1.25 }],
  ["gemini-2.5-flash-lite", { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.1 }],
  ["gemini-2.5-flash", { inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.3 }],
  ["gemini-2.0-flash", { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.1 }],

  // DeepSeek
  ["deepseek-reasoner", { inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14, cacheWritePerMillion: 0.55 }],
  ["deepseek-chat", { inputPerMillion: 0.27, outputPerMillion: 1.1, cacheReadPerMillion: 0.07, cacheWritePerMillion: 0.27 }]
];

const FALLBACK_PRICING: ModelPricing = {
  inputPerMillion: 2.0,
  outputPerMillion: 8.0,
  cacheReadPerMillion: 0.2,
  cacheWritePerMillion: 2.5
};

function normalizeModelName(rawModel: string): string {
  const lower = rawModel.trim().toLowerCase();
  const slashIndex = lower.lastIndexOf("/");
  const stripped = slashIndex >= 0 ? lower.slice(slashIndex + 1) : lower;
  return stripped.replace(/^models\//, "");
}

export function lookupModelPricing(rawModel: string): {
  pricing: ModelPricing;
  known: boolean;
} {
  if (!rawModel) {
    return { pricing: FALLBACK_PRICING, known: false };
  }
  const normalized = normalizeModelName(rawModel);
  for (const [prefix, pricing] of MODEL_PRICING_TABLE) {
    if (
      normalized === prefix ||
      normalized.startsWith(`${prefix}-`) ||
      normalized.startsWith(`${prefix}@`) ||
      normalized.startsWith(`${prefix}:`)
    ) {
      return { pricing, known: true };
    }
  }
  return { pricing: FALLBACK_PRICING, known: false };
}

export function calculateCost(rawModel: string, usage: TokenUsage): CostBreakdown {
  const { pricing, known } = lookupModelPricing(rawModel);

  const inputUsd = (usage.inputTokens / 1_000_000) * pricing.inputPerMillion;
  const outputUsd = (usage.outputTokens / 1_000_000) * pricing.outputPerMillion;
  const cacheReadUsd =
    (usage.cacheReadTokens / 1_000_000) * pricing.cacheReadPerMillion;
  const cacheWriteUsd =
    (usage.cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMillion;

  const totalUsd = inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd;
  const wouldHaveCostForCached =
    (usage.cacheReadTokens / 1_000_000) * pricing.inputPerMillion;
  const savedByCacheUsd = Math.max(0, wouldHaveCostForCached - cacheReadUsd);

  return {
    inputUsd: roundUsd(inputUsd),
    outputUsd: roundUsd(outputUsd),
    cacheReadUsd: roundUsd(cacheReadUsd),
    cacheWriteUsd: roundUsd(cacheWriteUsd),
    totalUsd: roundUsd(totalUsd),
    savedByCacheUsd: roundUsd(savedByCacheUsd),
    knownPricing: known
  };
}

export function estimateCacheBreakPenaltyUsd(
  rawModel: string,
  invalidatedTokens: number
): number {
  if (invalidatedTokens <= 0) return 0;
  const { pricing } = lookupModelPricing(rawModel);
  const fullCost = (invalidatedTokens / 1_000_000) * pricing.inputPerMillion;
  const cachedCost =
    (invalidatedTokens / 1_000_000) * pricing.cacheReadPerMillion;
  return roundUsd(Math.max(0, fullCost - cachedCost));
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
