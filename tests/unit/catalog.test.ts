import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogPrice } from "../../src/agent/catalog";
import { resolveTaskSpending, saveTaskPrice } from "../../src/settings/spending";
import { TaskSpending } from "../../src/agent/spending";
import { fakeStorage } from "./fake-storage";

const model = "claude-new";
const base = { input: 2, output: 10 };
const tier = { input: 4, output: 15, tier: { type: "context", size: 100_000 } };

function mockCatalog(cost: unknown, provider = "anthropic") {
  const fetch = vi.fn(async () => Response.json({
    [provider]: { models: { [model]: { id: model, cost } } },
  }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Scout model price catalog", () => {
  it("downloads the public catalog without identifying the model and preserves context rates", async () => {
    const fetch = mockCatalog({ ...base, tiers: [tier] });
    expect(await catalogPrice(fakeStorage(), "anthropic", model)).toEqual({
      inputPerMTok: 2, outputPerMTok: 10,
      longPrompt: { overInputTokens: 100_000, inputPerMTok: 4, outputPerMTok: 15 },
    });
    expect(fetch).toHaveBeenCalledWith("https://models.dev/api.json", expect.objectContaining({
      credentials: "omit", referrerPolicy: "no-referrer",
    }));
  });

  it("requires an exact provider and model match", async () => {
    mockCatalog(base, "openai");
    expect(await catalogPrice(fakeStorage(), "anthropic", model)).toBeUndefined();
    mockCatalog(base);
    expect(await catalogPrice(fakeStorage(), "anthropic", "claude-new-pro")).toBeUndefined();
  });

  it.each([
    { input: 0, output: 10 },
    { input: 2, output: "10" },
    { ...base, context_over_200k: { input: 5, output: 20 } },
    { ...base, tiers: [{ ...tier, tier: { type: "volume", size: 100 } }] },
    { ...base, tiers: [tier, { ...tier, tier: { type: "context", size: 200_000 } }] },
  ])("ignores invalid rates or unsupported tiers %j", async cost => {
    mockCatalog(cost);
    expect(await catalogPrice(fakeStorage(), "anthropic", model)).toBeUndefined();
  });

  it("falls back to manual pricing offline", async () => {
    mockCatalog(base).mockRejectedValue(new Error("offline"));
    expect(await catalogPrice(fakeStorage(), "anthropic", model)).toBeUndefined();
  });

  it("shares cached rates for a day and honors forced refresh", async () => {
    const storage = fakeStorage();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetch = mockCatalog(base);
    fetch.mockResolvedValueOnce(Response.json({
      anthropic: { models: { [model]: { id: model, cost: base } } },
      openai: { models: { "gpt-new": { id: "gpt-new", cost: { input: 1, output: 5 } } } },
    }));
    const load = (refresh = false) => catalogPrice(storage, "anthropic", model, refresh);
    expect((await load())?.inputPerMTok).toBe(2);
    clock.mockReturnValue(now + 23 * 3_600_000);
    expect((await load())?.inputPerMTok).toBe(2);
    expect((await catalogPrice(storage, "openai", "gpt-new"))?.inputPerMTok).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 25 * 3_600_000);
    await load();
    expect(fetch).toHaveBeenCalledTimes(2);
    mockCatalog({ ...base, input: 3 });
    expect((await load(true))?.inputPerMTok).toBe(3);
  });
});

it("looks up missing prices only after consent and respects manual rates", async () => {
  const storage = fakeStorage();
  const fetch = mockCatalog(base);
  await resolveTaskSpending(storage, "anthropic", model, false);
  await resolveTaskSpending(storage, "anthropic", "apple-on-device", true);
  await resolveTaskSpending(storage, "anthropic", "claude-sonnet-5-6", true);
  const custom = { inputPerMTok: 1, outputPerMTok: 4 };
  await saveTaskPrice(storage, "anthropic", model, custom);
  expect(await resolveTaskSpending(storage, "anthropic", model, true)).toEqual({ maxUsd: 1, price: custom });
  expect(fetch).not.toHaveBeenCalled();
  await saveTaskPrice(storage, "anthropic", model, null);
  const limits = await resolveTaskSpending(storage, "anthropic", model, true);
  const budget = new TaskSpending(model, limits.maxUsd, limits.price ?? limits.automatic);
  const request = { model, maxTokens: 100_000, messages: [] };
  expect(budget.preflight(request)).toBeGreaterThan(0);
  expect(budget.preflight(request)).toBeLessThan(request.maxTokens);
  budget.charge(request, { inputTokens: 1000, outputTokens: 500 });
  expect(budget.spentUsd).toBeCloseTo(0.007);
});
