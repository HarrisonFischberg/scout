import { describe, expect, it } from "vitest";
import { loadTaskSpending, saveTaskLimit, saveTaskPrice } from "../../src/settings/spending";
import type { StorageArea } from "../../src/settings/settings";

function memory(): StorageArea {
  const data: Record<string, unknown> = {};
  return {
    async get() { return { ...data }; },
    async set(items) { Object.assign(data, items); },
    async clear() { for (const key of Object.keys(data)) delete data[key]; },
  };
}

describe("Scout task spending preferences", () => {
  const rate = { inputPerMTok: 0.1, outputPerMTok: 4.25 };
  it("defaults to one dollar and remembers the limit separately from model rates", async () => {
    const storage = memory();
    const load = (provider = "openai", model = "my-model") => loadTaskSpending(storage, provider, model);
    expect(await load()).toEqual({ maxUsd: 1 });
    await saveTaskLimit(storage, 2.25);
    await saveTaskPrice(storage, "openai", "my-model", rate);
    expect(await load()).toEqual({ maxUsd: 2.25, price: rate });
    expect(await load("anthropic")).toEqual({ maxUsd: 2.25 });
    expect(await load("openai", "new-model")).toEqual({ maxUsd: 2.25 });
    await saveTaskPrice(storage, "openai", "my-model", null);
    expect(await load()).toEqual({ maxUsd: 2.25 });
    await storage.clear();
    expect(await load()).toEqual({ maxUsd: 1 });
  });

  it.each([-3, 0, NaN, Infinity])("rejects an invalid amount (%s) without losing prior settings", async value => {
    const storage = memory();
    await saveTaskLimit(storage, 0.25);
    await saveTaskPrice(storage, "openai", "test", rate);
    await expect(saveTaskLimit(storage, value)).rejects.toThrow(RangeError);
    await expect(saveTaskPrice(storage, "openai", "test", { ...rate, inputPerMTok: value })).rejects.toThrow(RangeError);
    expect(await loadTaskSpending(storage, "openai", "test")).toEqual({ maxUsd: 0.25, price: rate });
  });

  it("ignores malformed preferences and propagates read failures", async () => {
    const storage = memory();
    await storage.set({ scoutMaxUsd: "1e50", "scoutRates:openai:test": { ...rate, outputPerMTok: -2 } });
    expect(await loadTaskSpending(storage, "openai", "test")).toEqual({ maxUsd: 1 });
    storage.get = async () => { throw new Error("unavailable"); };
    await expect(loadTaskSpending(storage, "openai", "test")).rejects.toThrow("unavailable");
  });
});
