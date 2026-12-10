// Retry when the provider is busy (src/providers/retry.ts): a 429, 529, other
// 5xx or a dropped connection before anything came back is tried again, at
// most twice, with jittered backoff; never after output, never for key,
// billing or request errors, and Stop ends the wait at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProvider, ProviderError, type FetchLike, type StreamEvent } from "../../src/providers";
import { MAX_RETRY_WAIT_MS, retryDelay } from "../../src/providers/retry";
import { stepText } from "../../src/chat/steps";
import { checkSchema, WORKER_EVENTS } from "../../src/bridge/messages";
import { fromWire, toWire } from "../../src/server/protocol";

// Synthetic streams written by hand.
function sse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const ok = [
  { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
];
const status = (s: number, headers: Record<string, string> = {}): Response => new Response("{}", { status: s, headers });
const req = { model: "m", messages: [{ role: "user" as const, content: "hi" }], maxTokens: 64 };

/** Scripted fetch: one response (or thrown error) per call. */
function script(...steps: Array<Response | (() => Response) | Error>): { f: FetchLike; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    f: async () => {
      const s = steps[Math.min(n++, steps.length - 1)]!;
      if (s instanceof Error) throw s;
      return typeof s === "function" ? s() : s;
    },
  };
}

/** Runs the stream to the end with fake timers advancing; resolves to its events or its error. */
async function drain(gen: AsyncGenerator<StreamEvent>): Promise<{ events: StreamEvent[]; error?: unknown }> {
  const events: StreamEvent[] = [];
  const run = (async () => {
    for await (const e of gen) events.push(e);
  })().then(
    () => ({ events }),
    (error: unknown) => ({ events, error }),
  );
  await vi.runAllTimersAsync();
  return run;
}

const retries = (events: StreamEvent[]) => events.filter((e) => e.type === "progress" && e.step.step === "retry");

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(["anthropic", "openai"] as const)("%s retries", (id) => {
  const success = id === "anthropic" ? () => sse(ok) : () => sse([{ type: "response.output_text.delta", delta: "Hi" }, { type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2 } } }]);

  it("retries a 529, then a 503, and succeeds", async () => {
    const s = script(status(529), status(503), success);
    const { events, error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(error).toBeUndefined();
    expect(s.calls()).toBe(3);
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", delta: "Hi" }]);
    // Each retry is a step: the panel's status line and the debug log (status and wait, nothing else).
    expect(retries(events)).toEqual([
      { type: "progress", step: { step: "retry", detail: "529, try 2 of 3 in 1s" } },
      { type: "progress", step: { step: "retry", detail: "503, try 3 of 3 in 2s" } },
    ]);
  });

  it("retries a dropped connection", async () => {
    const s = script(new TypeError("Failed to fetch"), success);
    const { events, error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(error).toBeUndefined();
    expect(s.calls()).toBe(2);
    expect(retries(events)).toHaveLength(1);
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("gives up after 2 retries with the same error as before", async () => {
    const s = script(status(529));
    const { error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(3);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe("provider_unavailable");
    expect((error as ProviderError).userMessage).toBe("The provider is having problems. Try again shortly.");
  });

  it.each([
    [401, "auth_invalid"],
    [403, "auth_invalid"],
    [400, "bad_request"],
  ])("never retries a %i (%s)", async (code, want) => {
    const s = script(status(code), success);
    const { events, error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe(want);
    expect(retries(events)).toHaveLength(0);
  });

  it("never retries an account out of credit, even on a 429", async () => {
    const quota = () => new Response(JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details." } }), { status: 429 });
    const s = script(quota, success);
    const { error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe("no_credit");
  });

  it("honours retry-after on a 429", async () => {
    const s = script(status(429, { "retry-after": "7" }), success);
    const p = createProvider(id, { apiKey: "k", fetch: s.f }).stream(req);
    const events: StreamEvent[] = [];
    const run = (async () => {
      for await (const e of p) events.push(e);
    })();
    await vi.advanceTimersByTimeAsync(6_900);
    expect(s.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    await run;
    expect(s.calls()).toBe(2);
    expect(retries(events)).toEqual([{ type: "progress", step: { step: "retry", detail: "429, try 2 of 3 in 7s" } }]);
  });

  it("fails at once, as before, when retry-after is longer than the cap", async () => {
    const s = script(status(429, { "retry-after": String(MAX_RETRY_WAIT_MS / 1000 + 1) }), success);
    const { events, error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe("rate_limited");
    expect(retries(events)).toHaveLength(0);
  });

  it("Stop during the wait ends it at once, with no further request", async () => {
    const s = script(status(529), success);
    const ac = new AbortController();
    const p = createProvider(id, { apiKey: "k", fetch: s.f }).stream({ ...req, signal: ac.signal });
    const events: StreamEvent[] = [];
    const run = (async () => {
      for await (const e of p) events.push(e);
    })().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(retries(events)).toHaveLength(1);
    ac.abort();
    const error = await run;
    expect(error).toBeInstanceOf(ProviderError);
    expect(s.calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("no retry when the request was stopped before it failed", async () => {
    const ac = new AbortController();
    const s = script(new TypeError("aborted"), success);
    ac.abort();
    const { error } = await drain(createProvider(id, { apiKey: "k", fetch: s.f }).stream({ ...req, signal: ac.signal }));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe("network");
  });
});

describe("anthropic: no retry after output", () => {
  it("does not retry once text has been passed on", async () => {
    const s = script(() => sse([...ok.slice(0, 3), { type: "error", error: { type: "overloaded_error" } }]), () => sse(ok));
    const { events, error } = await drain(createProvider("anthropic", { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe("stream_error");
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", delta: "Hi" }]);
    expect(retries(events)).toHaveLength(0);
  });

  it("does not retry once a tool call has been passed on", async () => {
    const tool = [
      { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "click" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "error", error: { type: "overloaded_error" } },
    ];
    const s = script(() => sse(tool), () => sse(ok));
    const { events, error } = await drain(createProvider("anthropic", { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect(error).toBeInstanceOf(ProviderError);
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(1);
  });

  it("retries an overloaded error sent in the stream before any output", async () => {
    const s = script(() => sse([ok[0]!, { type: "error", error: { type: "overloaded_error" } }]), () => sse(ok));
    const { events, error } = await drain(createProvider("anthropic", { apiKey: "k", fetch: s.f }).stream(req));
    expect(error).toBeUndefined();
    expect(s.calls()).toBe(2);
    expect(retries(events)).toHaveLength(1);
  });

  it("does not retry other in-stream errors", async () => {
    const s = script(() => sse([ok[0]!, { type: "error", error: { type: "invalid_request_error" } }]), () => sse(ok));
    const { error } = await drain(createProvider("anthropic", { apiKey: "k", fetch: s.f }).stream(req));
    expect(s.calls()).toBe(1);
    expect((error as ProviderError).code).toBe("stream_error");
  });
});

describe("retry timing", () => {
  it("backs off with jitter when the provider names no wait", () => {
    const busy = new ProviderError("anthropic", "provider_unavailable", 529);
    expect(retryDelay(busy, 0, () => 0)).toBe(500);
    expect(retryDelay(busy, 0, () => 0.999)).toBe(1499);
    expect(retryDelay(busy, 1, () => 0)).toBe(1000);
    expect(retryDelay(busy, 1, () => 0.999)).toBe(2998);
  });
  it("a 5xx's long retry-after falls back to backoff instead of failing", () => {
    expect(retryDelay(new ProviderError("anthropic", "provider_unavailable", 503, 60), 0, () => 0.5)).toBe(1000);
    expect(retryDelay(new ProviderError("anthropic", "rate_limited", 429, 60), 0)).toBeNull();
    expect(retryDelay(new ProviderError("anthropic", "rate_limited", 429, 20), 0)).toBe(20_000);
  });
});

describe("retry step", () => {
  it("reads in plain English and survives the port and bridge schema", () => {
    expect(stepText({ step: "retry", detail: "529, try 2 of 3 in 1s" }, { summary: false })).toBe("The AI service is busy. Trying again…");
    const wire = toWire("m", { seq: 1, event: { kind: "step", step: { step: "retry", detail: "529, try 2 of 3 in 1s" } } });
    expect(checkSchema(WORKER_EVENTS["chat.event"], wire)).toBeNull();
    expect(fromWire(wire)?.event).toEqual({ kind: "step", step: { step: "retry", detail: "529, try 2 of 3 in 1s" } });
  });
});
