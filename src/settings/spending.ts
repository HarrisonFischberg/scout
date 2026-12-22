// The limit applies to each new task. Rates are independent for each provider
// and model, so switching models never reuses another model's prices.
import { catalogPrice } from "../agent/catalog";
import { scoutPriceFor } from "../agent/openai-prices";
import type { ModelPrice } from "../cost";
import { APPLE_MODEL } from "../providers/apple";
import type { StorageArea } from "./settings";

export const DEFAULT_TASK_USD = 1;
const LIMIT_KEY = "scoutMaxUsd";
const rateKey = (provider: string, model: string) => "scoutRates:" + provider + ":" + model;

export interface TaskSpending {
  maxUsd: number;
  price?: ModelPrice;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export async function loadTaskSpending(storage: StorageArea | undefined, provider: string, model: string): Promise<TaskSpending> {
  if (!storage) return { maxUsd: DEFAULT_TASK_USD };
  const key = rateKey(provider, model);
  const saved = await storage.get([LIMIT_KEY, key]);
  const limit = saved[LIMIT_KEY];
  const maxUsd = positive(limit) ? limit : DEFAULT_TASK_USD;
  const rate = saved[key] as Partial<ModelPrice> | undefined;
  if (!positive(rate?.inputPerMTok) || !positive(rate?.outputPerMTok)) return { maxUsd };
  return { maxUsd, price: { inputPerMTok: rate.inputPerMTok, outputPerMTok: rate.outputPerMTok } };
}

/** Called after provider consent. Built-in and user-entered rates need no network. */
export async function resolveTaskSpending(storage: StorageArea | undefined, provider: string, model: string,
  allowLookup: boolean, refresh = false): Promise<TaskSpending & { automatic?: ModelPrice }> {
  const saved = await loadTaskSpending(storage, provider, model);
  if (!storage || !allowLookup || model === APPLE_MODEL || saved.price || scoutPriceFor(model)) return saved;
  return { ...saved, automatic: await catalogPrice(storage, provider, model, refresh) };
}

export async function saveTaskLimit(storage: StorageArea, maxUsd: number): Promise<void> {
  if (!positive(maxUsd)) throw new RangeError("Enter a spending limit greater than zero.");
  await storage.set({ [LIMIT_KEY]: maxUsd });
}

export async function saveTaskPrice(storage: StorageArea, provider: string, model: string, price: ModelPrice | null): Promise<void> {
  if (price && (!positive(price.inputPerMTok) || !positive(price.outputPerMTok))) {
    throw new RangeError("Enter both prices as positive numbers.");
  }
  await storage.set({ [rateKey(provider, model)]: price && { inputPerMTok: price.inputPerMTok, outputPerMTok: price.outputPerMTok } });
}
