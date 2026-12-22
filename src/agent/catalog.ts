import type { ModelPrice } from "../cost";
import type { StorageArea } from "../settings/settings";

// Public list prices in USD per million tokens. Never send the chosen model,
// provider credentials, or browsing context to the catalog.
const URL = "https://models.dev/api.json";
const KEY = "scoutPriceCatalogV1";
const HOUR = 3_600_000;
type Catalog = { at: number; prices: Record<string, unknown> };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseCost(cost: unknown): ModelPrice | undefined {
  if (!record(cost) || !positive(cost.input) || !positive(cost.output)) return;
  const base = { inputPerMTok: cost.input, outputPerMTok: cost.output };
  // The legacy 200k field duplicates the explicit tier on newer models.
  // Never silently flatten a rate schedule we cannot represent.
  if (cost.tiers === undefined && cost.context_over_200k === undefined) return base;
  if (!Array.isArray(cost.tiers) || cost.tiers.length !== 1) return;
  const row = cost.tiers[0];
  if (!record(row) || !record(row.tier) || row.tier.type !== "context" ||
      !positive(row.tier.size) || !Number.isSafeInteger(row.tier.size) ||
      !positive(row.input) || !positive(row.output) || row.input < cost.input || row.output < cost.output) return;
  const legacy = cost.context_over_200k;
  if (legacy !== undefined && (!record(legacy) || legacy.input !== row.input || legacy.output !== row.output)) return;
  return { ...base, longPrompt: { overInputTokens: row.tier.size, inputPerMTok: row.input, outputPerMTok: row.output } };
}

async function download(): Promise<Catalog | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(URL, {
      credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: controller.signal,
    });
    if (!response.ok) return;
    const data: unknown = await response.json();
    if (!record(data)) return;
    const prices: Record<string, unknown> = {};
    for (const provider of ["anthropic", "openai"]) {
      const section = data[provider];
      if (!record(section) || !record(section.models)) continue;
      for (const [id, model] of Object.entries(section.models)) {
        if (!record(model) || model.id !== id) continue;
        const price = parseCost(model.cost);
        if (price) prices[provider + ":" + id] = model.cost;
      }
    }
    return Object.keys(prices).length ? { at: Date.now(), prices } : undefined;
  } finally {
    clearTimeout(timer);
  }
}

let pending: Promise<Catalog | undefined> | undefined;

export async function catalogPrice(storage: StorageArea, provider: string, model: string, refresh = false): Promise<ModelPrice | undefined> {
  if (provider !== "anthropic" && provider !== "openai") return;
  const id = provider + ":" + model;
  try {
    if (!refresh) {
      const saved = (await storage.get(KEY))[KEY] as Catalog | undefined;
      if (saved && positive(saved.at) && record(saved.prices)) {
        const price = saved.prices[id];
        const age = Date.now() - saved.at;
        // Retry misses sooner so a new listing can be picked up the same day.
        if (age >= 0 && age < (price ? 24 : 1) * HOUR) {
          return parseCost(price);
        }
      }
    }
    pending ??= download().finally(() => { pending = undefined; });
    const catalog = await pending;
    if (!catalog) return;
    await storage.set({ [KEY]: catalog }).catch(() => undefined);
    return parseCost(catalog.prices[id]);
  } catch {
    // No guessed or expired rates. Settings still offers manual entry.
    return;
  }
}
