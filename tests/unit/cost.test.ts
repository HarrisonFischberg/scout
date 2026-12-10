import { describe, expect, it } from "vitest";
import { estimateCostUsd, formatCostLine } from "../../src/cost";
import { checkSchema, WORKER_EVENTS } from "../../src/bridge/messages";
import { fromWire, toWire } from "../../src/server/protocol";

describe("cost", () => {
  it("computes input and output cost per million tokens", () => {
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 0 })).toBe(2);
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 1_000_000 })).toBe(10);
    expect(
      estimateCostUsd("claude-sonnet-5-5", { inputTokens: 1500, outputTokens: 500 }),
    ).toBeCloseTo(0.008, 10);
  });
  it("prices the current Claude models from the recorded table", () => {
    expect(estimateCostUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(24);
    expect(estimateCostUsd("claude-opus-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(30);
    expect(estimateCostUsd("claude-fable-5-1", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(60);
    expect(estimateCostUsd("claude-fable-5-2", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(48);
    expect(estimateCostUsd("claude-mythos-5-2", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(48);
    expect(estimateCostUsd("claude-haiku-4-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(6);
  });
  it("uses a dated snapshot's model row", () => {
    expect(estimateCostUsd("claude-haiku-4-5-20251001", { inputTokens: 1_000_000, outputTokens: 0 })).toBe(1);
  });
  it("prices a Haiku 5.5 prompt over 100,000 tokens at the long-prompt rate", () => {
    expect(estimateCostUsd("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01, 10);
    expect(estimateCostUsd("claude-haiku-5-5", { inputTokens: 100_001, outputTokens: 1_000_000 })).toBeCloseTo(0.0500005 + 2.5, 10);
  });
  it("prices cache reads at a tenth of the input price and 5-minute cache writes at 1.25 times", () => {
    // Opus 4.8: $5 input. 1M prompt tokens: 200k plain, 300k written, 500k read.
    expect(estimateCostUsd("claude-opus-4-8", { inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 300_000, cacheReadTokens: 500_000 })).toBeCloseTo(
      0.2 * 5 + 0.3 * 5 * 1.25 + 0.5 * 0.5,
      10,
    );
  });
  it("uses a model's own cache read rate where it differs", () => {
    // Opus 5.5 reads at $0.20, Sonnet 5.5 at $0.10, Fable 5.1 at $0.25 (per MTok).
    expect(estimateCostUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 10);
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.1, 10);
    expect(estimateCostUsd("claude-fable-5-1", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.25, 10);
    // Fable 5.2: reads $0.20, 5-minute writes $10 (1.25 x $8).
    expect(estimateCostUsd("claude-fable-5-2", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 10);
    expect(estimateCostUsd("claude-fable-5-2", { inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 1_000_000 })).toBeCloseTo(10, 10);
    // Writes stay 1.25x the input price.
    expect(estimateCostUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 1_000_000 })).toBeCloseTo(5, 10);
  });
  it("a cached follow-up costs less than the same prompt uncached", () => {
    const uncached = estimateCostUsd("claude-sonnet-5-5", { inputTokens: 40_000, outputTokens: 500 })!;
    const cached = estimateCostUsd("claude-sonnet-5-5", { inputTokens: 40_000, outputTokens: 500, cacheReadTokens: 38_000 })!;
    expect(cached).toBeLessThan(uncached);
    expect(cached).toBeCloseTo((2000 * 2 + 38_000 * 0.1 + 500 * 10) / 1_000_000, 10);
  });
  it("counts cached tokens toward Haiku 5.5's long-prompt threshold and prices them at that rate", () => {
    // 150k prompt, 120k of it read from the cache: long-prompt input $0.50, read a tenth of that.
    expect(estimateCostUsd("claude-haiku-5-5", { inputTokens: 150_000, outputTokens: 0, cacheReadTokens: 120_000 })).toBeCloseTo((30_000 * 0.5 + 120_000 * 0.05) / 1_000_000, 12);
  });
  it("adds $10 per 1,000 web searches", () => {
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, webSearches: 3 })).toBeCloseTo(0.03, 10);
  });
  it("returns null for a model with no recorded price", () => {
    expect(estimateCostUsd("gpt-5", { inputTokens: 10, outputTokens: 10 })).toBeNull();
  });
  it("formats one cost line", () => {
    expect(formatCostLine("claude-sonnet-5-5", { inputTokens: 1500, outputTokens: 500 })).toBe("Cost: $0.0080");
    expect(formatCostLine("claude-opus-5-5", { inputTokens: 200_000, outputTokens: 100_000 })).toBe("Cost: $2.80");
    expect(formatCostLine("claude-sonnet-5-5", { inputTokens: 20, outputTokens: 5 })).toBe("Cost: <$0.0001");
    expect(formatCostLine("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0 })).toBe("Cost: $0.00");
  });
  it("says not available instead of guessing", () => {
    const s = formatCostLine("gpt-5", { inputTokens: 10, outputTokens: 5 });
    expect(s).toBe("Cost: not available for gpt-5");
    expect(s).not.toContain("$");
  });
  it("cache counts reach the panel's cost line (port, bridge schema)", () => {
    const usage = { inputTokens: 40_000, outputTokens: 500, cacheReadTokens: 38_000, cacheWriteTokens: 1_500 };
    const wire = toWire("m", { seq: 1, event: { kind: "usage", usage } });
    expect(checkSchema(WORKER_EVENTS["chat.event"], wire)).toBeNull();
    expect(fromWire(wire)?.event).toEqual({ kind: "usage", usage });
    // Without cache counts the wire is as before.
    expect(toWire("m", { seq: 2, event: { kind: "usage", usage: { inputTokens: 1, outputTokens: 2 } } })).not.toHaveProperty("cache_read_tokens");
  });
});
