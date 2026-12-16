// Find coupons host in the worker (owner request 2026-10-19): the run keeps
// going with no panel open, a panel that opens later catches up with every
// event so far (including a question still waiting), Stop comes from the
// panel or the overlay in the run's own tab only, and the outcome is saved.
// Fake tab and cart, synthetic codes; no provider call leaves the test.
import { describe, expect, it } from "vitest";
import { BridgeError, checkSchema, WORKER_EVENTS } from "../../src/bridge/messages";
import type { OverlayRequest } from "../../src/content-api";
import type { CartState } from "../../src/coupons/finder";
import type { CouponPage } from "../../src/coupons/tab-page";
import { ProviderError, type ProviderClient } from "../../src/providers";
import { CouponHost, failReason, COUPON_QUESTION, COUPON_PROGRESS_KEY, lostSummary, parseProgress, type CouponHostDeps } from "../../src/server/coupon-host";

// The web search finds nothing: the only code is the one the store's page shows.
const quiet: ProviderClient = {
  id: "anthropic",
  async *stream() {
    yield { type: "text", delta: "NONE\n" };
  },
};

const cartPage = (opts: { hang?: boolean } = {}): CouponPage => {
  const cart: CartState = { total: 100, currency: "USD", codes: [], platform: "shopify" };
  return {
    snapshot: () =>
      opts.hang
        ? new Promise(() => undefined)
        : Promise.resolve({ url: "https://shop.test/cart", title: "Cart", text: "Total: $100.00", elements: [], truncated: false }),
    act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
    cart: {
      info: async () => cart,
      // The store refuses every code.
      update: async (code) => ({ ...cart, codes: code ? [{ code, applicable: false }] : [] }),
      reload: async () => undefined,
    },
    storeCodes: async () => [{ code: "SYNTH5", context: "Use code SYNTH5 today" }],
    meta: async () => ({ title: "Synthetic Shop" }),
  };
};

type Progress = { data: Record<string, unknown>; get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
const progressStore = (): Progress => {
  const store: Progress = {
    data: {},
    get: async (key) => (key in store.data ? { [key]: JSON.parse(JSON.stringify(store.data[key])) } : {}),
    set: async (items) => void Object.assign(store.data, JSON.parse(JSON.stringify(items))),
  };
  return store;
};

function fake(page: CouponPage, blocked?: string, progress?: Progress, storage?: Progress, overrides: Partial<CouponHostDeps> = {}) {
  const overlay: OverlayRequest[] = [];
  const saved: Array<{ conv: string; question: string; answer: string }> = [];
  const posted: Array<Record<string, unknown>> = [];
  const host = new CouponHost({
    provider: async () => quiet,
    page: async () => page,
    ...(blocked ? { blocked: async () => blocked } : {}),
    tabs: () => ({ open: async () => null, read: async () => null, click: async () => false, close: async () => undefined, wait: async () => undefined }),
    allowBrowser: async () => false,
    overlay: async (_tab, req) => void overlay.push(req),
    save: async (e) => void saved.push(e),
    ...(progress ? { progress } : {}),
    ...(storage ? { storage } : {}),
    now: () => 1000,
    ...overrides,
  });
  const port = { postMessage: (m: unknown) => void posted.push((m as { payload: Record<string, unknown> }).payload) };
  return { host, overlay, saved, posted, port };
}

const until = async (ok: () => boolean, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("coupon host", () => {
  it("a tab close or wipe during startup cannot start a search afterward", async () => {
    for (const stage of ["policy", "provider", "page"] as const) {
      for (const close of [true, false]) {
        let release!: () => void, started!: () => void;
        const entered = new Promise<void>((ok) => { started = ok; });
        const gate = new Promise<void>((ok) => { release = ok; });
        const progress = progressStore();
        const f = fake(cartPage(), undefined, progress, undefined, {
          blocked: async () => { if (stage === "policy") { started(); await gate; } return null; },
          provider: async () => { if (stage === "provider") { started(); await gate; } return quiet; },
          page: async () => { if (stage === "page") { started(); await gate; } return cartPage(); },
        });
        const pending = f.host.start({ tab_id: 1, provider: "anthropic", model: "m", incognito: true, conv: "private" });
        await entered;
        if (close) f.host.stopForTab(1);
        else await f.host.stopAll();
        release();
        await expect(pending).rejects.toThrow(/stopped/i);
        expect(f.host.running(1)).toBe(false);
        expect(f.host.list().runs).toEqual([]);
        expect(f.overlay).toEqual([]);
        expect(f.saved).toEqual([]);
        expect(progress.data[COUPON_PROGRESS_KEY]).toBeUndefined();
      }
    }
  });

  it("stopAll waits for recovered summaries before a wipe", async () => {
    const progress = progressStore();
    progress.data[COUPON_PROGRESS_KEY] = { "2": { tab_id: 2, conv: "chat", started_at: 2, tried: 1 } };
    let release!: () => void, started!: () => void;
    const saving = new Promise<void>((ok) => { started = ok; });
    const gate = new Promise<void>((ok) => { release = ok; });
    const order: string[] = [];
    const f = fake(cartPage(), undefined, progress, undefined, { save: async () => { started(); await gate; order.push("save"); } });
    await saving;
    const stopped = f.host.stopAll().then(() => order.push("wipe"));
    await new Promise((ok) => setTimeout(ok, 1));
    release();
    await Promise.all([stopped, f.host.ready]);
    expect(order).toEqual(["save", "wipe"]);
  });

  it("preserves regular progress when the tab closes during worker startup", async () => {
    const progress = progressStore();
    progress.data[COUPON_PROGRESS_KEY] = { "5": { tab_id: 5, conv: "regular", started_at: 500, tried: 2 } };
    const f = fake(cartPage(), undefined, progress);
    f.host.stopForTab(5);
    await f.host.ready;
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({ conv: "regular" });
    expect(f.host.status(5)).toEqual({});
  });

  it("closing a tab during recovery leaves no summary for the next user of the tab number", async () => {
    const progress = progressStore(), local = progressStore();
    local.data.privateConversations = { "1": ["private"] };
    progress.data[COUPON_PROGRESS_KEY] = { "1": { tab_id: 1, incognito: true, conv: "private", started_at: 500, tried: 2 } };
    let release!: () => void, started!: () => void;
    const saving = new Promise<void>((ok) => { started = ok; });
    const gate = new Promise<void>((ok) => { release = ok; });
    const f = fake(cartPage(), undefined, progress, local, { save: () => { started(); return gate; } });
    await saving;
    f.host.stopForTab(1);
    release();
    await f.host.ready;
    expect(f.host.status(1)).toEqual({});
  });

  it("recovers only private summaries still owned by the original tab", async () => {
    const progress = progressStore(), local = progressStore();
    const row = { incognito: true, conv: "private", tab_id: 1, started_at: 500, tried: 2 };
    local.data.privateConversations = { "1": ["private"], "2": ["other"] };
    progress.data[COUPON_PROGRESS_KEY] = {
      "1": row,
      "2": { ...row, tab_id: 2, conv: "closed" },
      "3": { ...row, tab_id: 3, incognito: "true" },
    };
    const f = fake(cartPage(), undefined, progress, local);
    await f.host.ready;
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({ conv: "private", privateTab: "1" });
    expect(f.host.status(2)).toEqual({});
    f.host.stopForTab(1);
    expect(f.host.status(1)).toEqual({});
  });

  it("removes a private run on close, without saving it or leaving per-store statistics", async () => {
    const progress = progressStore(), local = progressStore();
    const f = fake(cartPage(), undefined, progress, local);
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "secret", incognito: true });
    await until(() => !!f.host.status(1).run?.prompt_id);
    expect(progress.data[COUPON_PROGRESS_KEY]).toMatchObject({ "1": { incognito: true, conv: "secret" } });
    expect(f.host.list().runs[0]).toMatchObject({ tab_id: 1, incognito: true, conv: "secret" });
    f.host.stopForTab(1);
    expect(f.host.status(1)).toEqual({});
    expect(f.host.list().runs).toEqual([]);
    await f.host.stopAll();
    expect(f.saved).toEqual([]);
    expect(progress.data[COUPON_PROGRESS_KEY]).toEqual({});
    expect(local.data).toEqual({});
  }, 30_000);

  it("never checkpoints private progress into the local fallback, but still saves an open tab's summary", async () => {
    const local = progressStore();
    const f = fake(cartPage(), undefined, local, local);
    await f.host.start({ tab_id: 2, provider: "anthropic", model: "m", conv: "p2", incognito: true });
    await until(() => !!f.host.status(2).run?.prompt_id);
    expect(local.data).toEqual({ [COUPON_PROGRESS_KEY]: {} });
    f.host.answer({ tab_id: 2, prompt_id: f.host.status(2).run!.prompt_id!, more: false });
    await until(() => !!f.saved.length);
    expect(f.saved[0]).toMatchObject({ conv: "p2", privateTab: "2" });
  }, 30_000);

  it("keeps running with no panel open; a panel that opens later catches up, answers the waiting question, and the outcome is saved", async () => {
    const f = fake(cartPage());
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c1" });
    expect(f.overlay[0]).toMatchObject({ type: "overlay:show", taskId: "coupons:1", state: "running" });
    // Nobody is watching: the code is tested and the question waits, with the page still glowing.
    await until(() => !!f.host.status(1).run?.prompt_id);
    // The host never brings the panel up itself: on iPhone that left Safari unable to open it (owner report 2026-10-19).
    expect(f.overlay[f.overlay.length - 1]).toMatchObject({ type: "overlay:state", state: "waiting" });
    // The panel opens: everything so far, in order, diagnostics stages included with their time in the run.
    const run = f.host.status(1).run!;
    expect(run.done).toBe(false);
    // The run's chat, so a panel showing another chat (after New chat) leaves it there.
    expect(run.conv).toBe("c1");
    const kinds = run.events.map((e) => e.kind);
    expect(kinds).toContain("say");
    expect(kinds).toContain("attempt");
    expect(kinds[kinds.length - 1]).toBe("ask");
    const traces = run.events.filter((e) => e.kind === "trace");
    expect(traces.length).toBeGreaterThan(0);
    for (const t of traces) expect(typeof t.at_ms).toBe("number");
    // Each tested code names the site it came from.
    expect(traces.some((t) => /^coupons:attempt 1 rejected from \S+$/.test(String(t.stage)))).toBe(true);
    expect(kinds).not.toContain("page");
    expect(run.events.map((e) => e.seq)).toEqual([...run.events.map((e) => e.seq)].sort((a, b) => a - b));
    expect(run.events.find((e) => e.kind === "attempt")?.attempt).toMatchObject({ code: "SYNTH5", accepted: false });
    f.host.watch(f.port, 1);
    expect(f.host.answer({ tab_id: 1, prompt_id: "nope", more: false })).toEqual({ accepted: false });
    expect(f.host.answer({ tab_id: 1, prompt_id: run.prompt_id!, more: false })).toEqual({ accepted: true });
    await until(() => f.host.status(1).run?.done === true);
    const done = f.posted.find((e) => e.kind === "done")!;
    expect(done).toMatchObject({ tab_id: 1, tone: "assistant", outcome: "done" });
    expect(f.posted.some((e) => e.kind === "answered")).toBe(true);
    expect(f.overlay[f.overlay.length - 1]).toEqual({ type: "overlay:hide" });
    await until(() => f.saved.length === 1);
    expect(f.saved[0]).toMatchObject({ conv: "c1", question: COUPON_QUESTION, answer: done.summary });
  }, 30_000);

  it("lists every tab's run for the chats menu, with its chat and store, and saves the store with the outcome", async () => {
    const f = fake(cartPage());
    expect(f.host.list()).toEqual({ runs: [] });
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c1", site: "shop.test" });
    await until(() => !!f.host.status(1).run?.prompt_id);
    const [run] = f.host.list().runs;
    expect(run).toMatchObject({ tab_id: 1, conv: "c1", site: "shop.test", done: false });
    expect(run!.prompt_id).toBeTruthy();
    expect(run).not.toHaveProperty("events");
    f.host.answer({ tab_id: 1, prompt_id: run!.prompt_id!, more: false });
    await until(() => f.saved.length === 1);
    expect(f.saved[0]).toMatchObject({ conv: "c1", site: "shop.test" });
    expect(f.host.list().runs[0]).toMatchObject({ done: true });
  }, 30_000);

  it("Safari unloads the worker mid-run: the next worker saves what the run found as a chat, and the panel on that tab gets it (owner report 2026-10-28)", async () => {
    const progress = progressStore();
    const f = fake(cartPage(), undefined, progress);
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c1", site: "shop.test" });
    await until(() => !!f.host.status(1).run?.prompt_id);
    // Every code is refused; the run asks after 30 (src/coupons/finder.ts).
    const tried = f.host.status(1).run!.events.filter((e) => e.kind === "attempt").length;
    expect(tried).toBeGreaterThan(1);
    await until(() => (progress.data[COUPON_PROGRESS_KEY] as Record<string, { tried: number }> | undefined)?.["1"]?.tried === tried);
    // Only what the chat needs: no page text, no page address.
    expect(progress.data[COUPON_PROGRESS_KEY]).toEqual({ "1": { tab_id: 1, conv: "c1", site: "shop.test", started_at: 1000, tried } });
    // A new worker on the same storage, as after Safari unloads and wakes it.
    const next = fake(cartPage(), undefined, progress);
    await next.host.ready;
    expect(next.saved).toHaveLength(1);
    expect(next.saved[0]).toMatchObject({ conv: "c1", site: "shop.test", question: COUPON_QUESTION });
    expect(next.saved[0]!.answer).toContain("It tried " + tried + " codes and none saved anything yet.");
    expect(next.host.status(1)).toEqual({ lost: { conv: "c1", at: 1000, answer: next.saved[0]!.answer } });
    expect(next.host.list()).toEqual({ runs: [] });
    expect(progress.data[COUPON_PROGRESS_KEY]).toEqual({});
    // Saved once: a third start finds nothing left.
    const third = fake(cartPage(), undefined, progress);
    await third.host.ready;
    expect(third.saved).toHaveLength(0);
    // A new run on the tab replaces the lost one.
    await next.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c2" });
    expect(next.host.status(1).lost).toBeUndefined();
    await Promise.all([f.host.stopAll(), next.host.stopAll()]);
  }, 30_000);

  it("a finished run leaves no progress behind", async () => {
    const progress = progressStore();
    const f = fake(cartPage(), undefined, progress);
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c1" });
    await until(() => !!f.host.status(1).run?.prompt_id);
    await f.host.stopAll();
    expect(progress.data[COUPON_PROGRESS_KEY]).toEqual({});
  }, 30_000);

  it("a lost run's chat says how far it got, and stored progress is checked", () => {
    const base = { tab_id: 1, conv: "c1", started_at: 1 };
    expect(lostSummary({ ...base, tried: 0 })).toContain("No codes were tried yet.");
    expect(lostSummary({ ...base, tried: 12, best: { code: "SAVE20", saving: 20, currency: "USD" } })).toContain("It tried 12 codes. Best so far: SAVE20, saving $20.00.");
    expect(parseProgress({ a: null, b: { tab_id: "1" }, c: { ...base, tried: 2, best: { code: 5 } }, d: [] })).toEqual([{ ...base, tried: 2 }]);
    expect(parseProgress("junk")).toEqual([]);
  });

  it("stopAll (Delete all data) ends every run and resolves only after each has saved", async () => {
    const f = fake(cartPage());
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m", conv: "c1" });
    await until(() => !!f.host.status(1).run?.prompt_id);
    await f.host.stopAll();
    expect(f.saved).toHaveLength(1);
    expect(f.host.status(1).run?.done).toBe(true);
  }, 30_000);

  it("Stop comes from the panel or the overlay in the run's own tab, hides the overlay at once, and one run per tab", async () => {
    const f = fake(cartPage({ hang: true }));
    await f.host.start({ tab_id: 1, provider: "anthropic", model: "m" });
    await expect(f.host.start({ tab_id: 1, provider: "anthropic", model: "m" })).rejects.toBeInstanceOf(BridgeError);
    expect(() => f.host.stop(1, { kind: "content", raw: { tab: { id: 2 } } })).toThrow(BridgeError);
    expect(f.host.stop(7)).toEqual({ ok: false });
    expect(f.host.stop(1, { kind: "content", raw: { tab: { id: 1 } } })).toEqual({ ok: true });
    expect(f.overlay[f.overlay.length - 1]).toEqual({ type: "overlay:hide" });
  });

  it("a site blocked in Settings or by the organization does not start, and the page is never touched", async () => {
    let touched = false;
    const page = cartPage();
    const f = fake({ ...page, snapshot: () => ((touched = true), page.snapshot()) }, "shop.test is blocked in Settings, so Scout cannot act on it.");
    await expect(f.host.start({ tab_id: 3, provider: "anthropic", model: "m" })).rejects.toThrow(/blocked in Settings/);
    expect(touched).toBe(false);
    expect(f.overlay).toEqual([]);
    expect(f.host.status(3).run).toBeFalsy();
  });

  it("a page it cannot reach does not start", async () => {
    const f = fake(cartPage());
    const host = new CouponHost({ ...(f.host as unknown as { deps: ConstructorParameters<typeof CouponHost>[0] }).deps, page: async () => Promise.reject(new Error("no")) });
    await expect(host.start({ tab_id: 3, provider: "anthropic", model: "m" })).rejects.toBeInstanceOf(BridgeError);
    expect(host.status(3)).toEqual({});
  });

  // Owner report 2026-10-26 (checkout.stripe.com): "Could not reach this page"
  // came with no stages at all. A watching panel now gets the reason, with no page address in it.
  it("tells a watching panel why a page could not be reached", async () => {
    const f = fake(cartPage());
    const host = new CouponHost({
      ...(f.host as unknown as { deps: ConstructorParameters<typeof CouponHost>[0] }).deps,
      page: async () => Promise.reject(new Error("Cannot access https://checkout.stripe.com/c/pay/cs_test_123 right now")),
    });
    host.watch(f.port, 4);
    await expect(host.start({ tab_id: 4, provider: "anthropic", model: "m" })).rejects.toThrow("Could not reach this page. Reload it and try again.");
    expect(f.posted.filter((p) => p.kind === "trace").map((p) => p.stage)).toEqual(["coupons:start-failed Error: Cannot access <url> right now"]);
    expect(failReason(new BridgeError("blocked-by-user", "Blocked"))).toBe("blocked-by-user: Blocked");
  });
  it("a checkpoint ask (seconds, best so far) passes the panel's message check", () => {
    expect(checkSchema(WORKER_EVENTS["coupons.event"], { tab_id: 1, seq: 1, kind: "ask", prompt_id: "more-1", tried: 30, seconds: 90, best: "SAVE20, 20% off (saves $20.00)" })).toBeNull();
  });

  // Owner report 2026-10-27 (getbeefy.co): no saved permission showed as "Could not reach this page".
  it("says when the provider needs permission, not that the page could not be reached", async () => {
    const f = fake(cartPage());
    const host = new CouponHost({
      ...(f.host as unknown as { deps: ConstructorParameters<typeof CouponHost>[0] }).deps,
      provider: async () => Promise.reject(new ProviderError("anthropic", "consent_required")),
    });
    await expect(host.start({ tab_id: 5, provider: "anthropic", model: "m" })).rejects.toThrow(
      "Scout needs your permission before it sends anything to this provider. Nothing was sent.",
    );
    expect(host.status(5)).toEqual({});
  });
  // Owner report 2026-10-19 (run #203): a coupon run's report showed no stages,
  // only the panel's own "port:reconnecting". The worker stamps each stage with
  // its time in the run, and the panel's port dropped every event that carried it.
  it("every event a watching panel receives passes the panel's message check, stages included", async () => {
    const f = fake(cartPage());
    f.host.watch(f.port, 3);
    await f.host.start({ tab_id: 3, provider: "anthropic", model: "m", conv: "c3" });
    await until(() => !!f.host.status(3).run?.prompt_id);
    f.host.answer({ tab_id: 3, prompt_id: f.host.status(3).run!.prompt_id!, more: false });
    await until(() => f.posted.some((p) => p.kind === "done"));
    expect(f.posted.some((p) => p.kind === "trace")).toBe(true);
    for (const p of f.posted) expect(checkSchema(WORKER_EVENTS["coupons.event"], p), String(p.kind)).toBeNull();
  }, 30_000);
});
