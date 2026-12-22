// Cost display (T014): token usage to an estimated USD figure. Prices are
// list prices per million tokens; sources are recorded in docs/claims-evidence.md.
import type { Usage } from "./providers/types";

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Prompt-cache reads, where the model's rate is not the usual tenth of the input price. */
  cacheReadPerMTok?: number;
  /** Higher prices for the whole request when its prompt is over `overInputTokens`. */
  longPrompt?: { overInputTokens: number; inputPerMTok: number; outputPerMTok: number };
}

export const PRICE_TABLE_DATE = "2026-12-21";

// A model absent from this table has no recorded source, so no estimate is shown.
// https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing"), fetched 2026-10-16.
// Cache reads that are not a tenth of the input price: claude-api skill model
// table and shared/prompt-caching.md "Economics" (cached 2026-11-03), which
// cite the same pricing page.
export const PRICES: Record<string, ModelPrice> = {
  // Fable / Mythos 5.2: claude-api skill model table (cached 2026-11-03), same pricing page.
  "claude-fable-5-2": { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
  "claude-mythos-5-2": { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
  "claude-fable-5-1": { inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25 },
  "claude-fable-5": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-mythos-5-1": { inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25 },
  "claude-mythos-5": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
  "claude-opus-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-8": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-7": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-6": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-sonnet-5-6": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  "claude-sonnet-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-sonnet-4-6": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-haiku-5-5": {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    longPrompt: { overInputTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
  },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5 },
};

// Same page, "Web search tool": $10 per 1,000 searches, on top of tokens.
const WEB_SEARCH_USD = 10 / 1000;
// Same sources, "Prompt caching": a cache read is 0.1x the input price unless
// the row says otherwise; a write (5-minute lifetime, the only one Scout uses) 1.25x.
const CACHE_READ = 0.1;
export const CACHE_WRITE = 1.25;

/** The price row for a model ID; dated snapshot IDs (…-20251001) use their model's row. */
export function priceFor(model: string): ModelPrice | undefined {
  return PRICES[model] ?? PRICES[model.replace(/-\d{8}$/, "")];
}

export function estimateCostUsd(model: string, usage: Usage): number | null {
  const base = priceFor(model);
  if (!base) return null;
  return costAtRates(base, usage);
}

export function costAtRates(base: ModelPrice, usage: Usage): number {
  // inputTokens is the whole prompt (cached parts included), as the long-prompt rate counts it.
  const long = base.longPrompt && usage.inputTokens > base.longPrompt.overInputTokens ? base.longPrompt : undefined;
  const price: ModelPrice = long ?? base;
  const read = usage.cacheReadTokens ?? 0;
  const wrote = usage.cacheWriteTokens ?? 0;
  const plain = Math.max(0, usage.inputTokens - read - wrote);
  const readPrice = long ? price.inputPerMTok * CACHE_READ : (base.cacheReadPerMTok ?? price.inputPerMTok * CACHE_READ);
  return (
    (plain * price.inputPerMTok + wrote * price.inputPerMTok * CACHE_WRITE + read * readPrice + usage.outputTokens * price.outputPerMTok) / 1_000_000 +
    (usage.webSearches ?? 0) * WEB_SEARCH_USD
  );
}

export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  return "$" + usd.toFixed(usd < 1 ? 4 : 2);
}

/** The one line shown under the conversation after a run: "Cost: $0.0123". */
export function formatCostLine(model: string, usage: Usage): string {
  const usd = estimateCostUsd(model, usage);
  return usd === null ? `Cost: not available for ${model}` : `Cost: ${formatUsd(usd)}`;
}

/** One cost line for a run that used more than one model: each part priced with its own model. */
export function formatCostLineParts(parts: Array<{ model: string; usage: Usage }>): string {
  let usd = 0;
  for (const p of parts) {
    if (!p.usage.inputTokens && !p.usage.outputTokens && !p.usage.webSearches) continue;
    const part = estimateCostUsd(p.model, p.usage);
    if (part === null) return `Cost: not available for ${p.model}`;
    usd += part;
  }
  return `Cost: ${formatUsd(usd)}`;
}
