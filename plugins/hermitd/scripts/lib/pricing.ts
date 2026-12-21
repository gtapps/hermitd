// Per-1M-token pricing (USD). Source of truth for all cost calculations.
// Verified 2026-12-21 against:
//   https://platform.claude.com/docs/en/about-claude/models/overview.md
//   https://platform.claude.com/docs/en/about-claude/pricing.md
//   https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md
// Change ONLY this file when Anthropic updates prices; bump the verified date to today.

export const PRICING_VERIFIED = '2026-12-21';

export const CACHE_WRITE_5M = 1.25;
export const CACHE_WRITE_1H = 2;
export const CACHE_READ = 0.1;

export type ModelPricing = {
  input: number;
  output: number;
  cacheReadMult?: number;
  fast?: { input: number; output: number };
  /** Rates for a whole request whose prompt (input plus cache tokens) is over `above`. */
  longContext?: { above: number; input: number; output: number };
};

export type CostByType = {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
};

const CURRENT_TIER: Record<string, string> = {
  // No Mythos API id is published; Mythos 5.2 rates equal Fable 5.2's (older Mythos is $10 / $50).
  mythos: 'claude-fable-5-2',
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
};

const PRICING: Record<string, ModelPricing> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheReadMult: 0.025, fast: { input: 16, output: 80 } },
  'claude-fable-5-1': { input: 10, output: 50, cacheReadMult: 0.025 },
  'claude-fable-5':   { input: 10, output: 50 },
  'claude-opus-5-6':  { input: 4, output: 20, cacheReadMult: 0.05, fast: { input: 8, output: 40 } },
  'claude-opus-5-5':  { input: 4, output: 20, cacheReadMult: 0.05, fast: { input: 8, output: 40 } },
  'claude-opus-5':    { input: 5, output: 25, fast: { input: 10, output: 50 } },
  'claude-opus-4-8':  { input: 5, output: 25, fast: { input: 10, output: 50 } },
  'claude-opus-4-7':  { input: 5, output: 25 },
  'claude-opus-4-6':  { input: 5, output: 25 },
  'claude-opus-4-5':  { input: 5, output: 25 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheReadMult: 0.05 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheReadMult: 0.05 },
  'claude-sonnet-5':  { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, longContext: { above: 100_000, input: 0.5, output: 2.5 } },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

const TIER_ORDER = ['mythos', 'fable', 'opus', 'sonnet', 'haiku'] as const;

function resolvePricing(model: string): { rates: ModelPricing; exact: boolean } {
  if (PRICING[model]) return { rates: PRICING[model], exact: true };
  const dated = /^(.*)-(\d{8})$/.exec(model);
  if (dated && PRICING[dated[1]]) return { rates: PRICING[dated[1]], exact: true };
  const lower = model.toLowerCase();
  for (const tier of TIER_ORDER) {
    if (lower.includes(tier)) {
      return { rates: PRICING[CURRENT_TIER[tier]], exact: false };
    }
  }
  return { rates: PRICING['claude-sonnet-5'], exact: false };
}

type Tokens = { input: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number; output: number; fast?: boolean };

/**
 * Prices token totals at base rates. A long-context tier is per request, so pass
 * `promptTokens` only when `t` is a single request; summed totals stay at base rates.
 */
function calculateCost(model: string, t: Tokens & { promptTokens?: number }): { total: number; byType: CostByType } {
  const { rates } = resolvePricing(model);
  const tier = rates.longContext && (t.promptTokens ?? 0) > rates.longContext.above ? rates.longContext : rates;
  const inputRate = t.fast && rates.fast ? rates.fast.input : tier.input;
  const outputRate = t.fast && rates.fast ? rates.fast.output : tier.output;
  const cacheReadRate = inputRate * (rates.cacheReadMult ?? CACHE_READ);
  const byType: CostByType = {
    input: (t.input / 1_000_000) * inputRate,
    cacheWrite:
      (t.cacheWrite5m / 1_000_000) * inputRate * CACHE_WRITE_5M +
      (t.cacheWrite1h / 1_000_000) * inputRate * CACHE_WRITE_1H,
    cacheRead: (t.cacheRead / 1_000_000) * cacheReadRate,
    output: (t.output / 1_000_000) * outputRate,
  };
  return { total: byType.input + byType.cacheWrite + byType.cacheRead + byType.output, byType };
}

/** Usage token counts as transcripts report them, for one request or a sum. */
export type UsageTokens = {
  inputTokens: number; cacheWriteTokens: number; cacheWrite1hTokens?: number;
  cacheReadTokens: number; outputTokens: number; fast?: boolean;
};

function toPricingTokens(tokens: UsageTokens): Tokens {
  // Clamped: the 1h split and the cache-write total are folded per request as
  // independent maxima, so a disagreeing pair could otherwise yield a negative 5m
  // component and a cost below the real figure.
  const cacheWrite1h = Math.min(tokens.cacheWrite1hTokens || 0, tokens.cacheWriteTokens);
  return {
    input: tokens.inputTokens,
    cacheWrite5m: tokens.cacheWriteTokens - cacheWrite1h,
    cacheWrite1h,
    cacheRead: tokens.cacheReadTokens,
    output: tokens.outputTokens,
    fast: tokens.fast,
  };
}

/** Prices each request on its own, so a per-request long-context tier applies, and sums them. */
function calculateRequestsCost(model: string, requests: Tokens[]): { total: number; byType: CostByType } {
  const byType: CostByType = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const r of requests) {
    const priced = calculateCost(model, { ...r, promptTokens: r.input + r.cacheWrite5m + r.cacheWrite1h + r.cacheRead });
    for (const k of Object.keys(byType) as Array<keyof CostByType>) byType[k] += priced.byType[k];
  }
  return { total: byType.input + byType.cacheWrite + byType.cacheRead + byType.output, byType };
}

export { PRICING, resolvePricing, calculateCost, calculateRequestsCost, toPricingTokens };
