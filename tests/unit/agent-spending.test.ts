import { describe, expect, it } from "vitest";
import { scoutPriceFor } from "../../src/agent/openai-prices";
import { TaskSpending } from "../../src/agent/spending";
import type { ChatRequest } from "../../src/providers/types";

const req: ChatRequest = { model: "claude-sonnet-5-5", maxTokens: 8000, messages: [{ role: "user", content: "Next" }] };

describe("Scout per-task spend", () => {
  it("allows Sonnet 5.6 without custom prices and charges its published rates", () => {
    const request = { ...req, model: "claude-sonnet-5-6" };
    const budget = new TaskSpending(request.model, 1);
    expect(budget.preflight(request)).toBe(request.maxTokens);
    budget.charge(request, { inputTokens: 1500, outputTokens: 500 });
    expect(budget.spentUsd).toBeCloseTo(0.008, 10);
  });

  it("shrinks output before a request, reserving tools, system, message and images", () => {
    const budget = new TaskSpending(req.model, 0.035);
    const basic = budget.preflight(req);
    expect(basic).toBeGreaterThan(512);
    expect(basic).toBeLessThan(8000);
    const full: ChatRequest = {
      ...req,
      system: "goal".repeat(100),
      tools: [{ name: "act", description: "do something", parameters: {} }],
      messages: [{ role: "user", content: [{ type: "text", text: "他".repeat(200) }, { type: "image", mediaType: "image/jpeg", data: "AA" }] }],
    };
    const cap = budget.preflight(full);
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(basic);
    const fallback = budget.charge({ ...full, maxTokens: cap });
    expect(fallback.inputTokens).toBeGreaterThan(8192 + 1024 + 400 + 600);
    expect(fallback.outputTokens).toBe(cap);
    expect(budget.spentUsd).toBeLessThanOrEqual(0.035);
    expect(budget.preflight(req)).toBe(0);
  });
  it("keeps cache reads and writes in the task ledger", () => {
    const budget = new TaskSpending(req.model);
    const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300 };
    expect(budget.charge(req, usage)).toEqual(usage);
    expect(budget.spentUsd).toBeCloseTo((600 * 0.1 + 300 * 2.5 + 100 * 2 + 100 * 10) / 1e6, 9);
  });
  it("uses provider counters, carrying the balance over hundreds of requests", () => {
    const budget = new TaskSpending(req.model, 1);
    for (let i = 0; i < 300; i++) {
      expect(budget.preflight(req)).toBe(8000);
      budget.charge(req, { inputTokens: 800, outputTokens: 100 });
    }
    expect(budget.spentUsd).toBeCloseTo(0.78, 9);
    expect(budget.remainingUsd).toBeCloseTo(0.22, 9);
    budget.charge(req, { inputTokens: 200000, outputTokens: 100 });
    expect(budget.remainingUsd).toBe(0);
    expect(budget.preflight(req)).toBe(0);
  });
  it("treats zero and malformed counters as missing independently", () => {
    const budget = new TaskSpending(req.model);
    expect(budget.charge(req, { inputTokens: 20, outputTokens: NaN })).toEqual({ inputTokens: 20, outputTokens: 8000 });
    expect(budget.charge(req, { inputTokens: 0, outputTokens: 25 }).inputTokens).toBeGreaterThan(0);
  });
  it("applies long-prompt rates per call, not to the cumulative token count", () => {
    const budget = new TaskSpending("claude-haiku-5-5");
    const turn = { ...req, model: budget.model };
    for (const inputTokens of [100000, 100000, 100001]) budget.charge(turn, { inputTokens, outputTokens: 1000 });
    expect(budget.spentUsd).toBeCloseTo(0.0735005, 9);
  });
  it("rejects unknown prices and invalid limits, including prototype keys", () => {
    for (const model of ["constructor", "__proto__", "new-model"]) {
      const budget = new TaskSpending(model);
      expect(budget.priced).toBe(false);
      expect(budget.preflight({ ...req, model })).toBe(0);
    }
    for (const usd of [-1, NaN, Infinity, 0]) expect(new TaskSpending(req.model, usd).preflight(req)).toBe(0);
  });
  it("only uses valid custom prices for the matching unknown model", () => {
    const budget = new TaskSpending("new-model", 1, { inputPerMTok: 1, outputPerMTok: 4 });
    expect(budget.preflight(req)).toBe(0);
    const turn = { ...req, model: budget.model };
    expect(budget.preflight(turn)).toBe(8000);
    budget.charge(turn, { inputTokens: 1000, outputTokens: 500 });
    expect(budget.spentUsd).toBeCloseTo(0.003, 9);
    expect(new TaskSpending("other", 1, { inputPerMTok: -1, outputPerMTok: 1 }).priced).toBe(false);
  });
  it("looks up dated snapshots without guessing at new models", () => {
    expect(scoutPriceFor("gpt-5-2025-08-07")).toEqual({ inputPerMTok: 1.25, outputPerMTok: 10 });
    expect(scoutPriceFor("gpt-5-unknown")).toBeUndefined();
    expect(scoutPriceFor("claude-haiku-4-5-20251001")?.inputPerMTok).toBe(1);
    expect(scoutPriceFor("gpt-5.5")?.longPrompt?.outputPerMTok).toBe(45);
  });
});
