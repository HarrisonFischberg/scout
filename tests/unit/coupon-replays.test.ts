// Replays of three owner-reported Find coupons bugs from saved pages, with no
// network: synthetic HTML under tests/fixtures/replays/ (invented stores, same
// structure as the owner's logs) read by the real modules.
//
// Already fully covered elsewhere, not repeated here:
//  - bunkerkc.com (PR #140), the hidden slide, image label and end-of-page popup:
//    tests/unit/coupon-page-codes.test.ts ("the whole page, hidden parts
//    included", "a run on the product page", "a run on the cart page") with
//    tests/fixtures/bunker-product.html. New here: the open shadow root, which
//    that fixture cannot express, and a run fed by the real page reader.
//  - sproos / shop.app (PR #131): tests/unit/coupon-store-first.test.ts ("the
//    real store behind a hosted checkout", "reading the store's own site", "a
//    whole run on a shop.app checkout"), using hand-made snapshots. New here:
//    the same chain from saved HTML pages, and that the About page is read
//    before the first web search.
//  - CARRY the FIRE (PR #171, #172): tests/unit/coupon-pages.test.ts ("always
//    applies the best code at the end", "reports the store's own discount line",
//    "reads the store's discount line for a code"), using a rule-based fake
//    store. New here: a checkout rendered as HTML, so the remove control, the
//    discount line and the amounts come from parsed markup.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Action, ActionResult } from "../../src/actions/executor";
import { AgentControl } from "../../src/agent/control";
import type { PageBrowser } from "../../src/coupons/browser-read";
import { couponSummary, runCouponSearch } from "../../src/coupons/finder";
import { runCouponJob, shownCodesLine, type CouponEvent } from "../../src/coupons/job";
import { identifyMerchant } from "../../src/coupons/merchant";
import { readDiscount } from "../../src/coupons/money";
import { pageCodes } from "../../src/coupons/page-codes";
import { htmlSnapshot, parseHtml } from "../../src/coupons/quiet-read";
import type { CartState } from "../../src/coupons/finder";
import type { CouponPage } from "../../src/coupons/tab-page";
import type { ProviderClient } from "../../src/providers";
import { buildSnapshot, type Snapshot, type SnapNode } from "../../src/snapshot/snapshot";

const fixture = (name: string): string => readFileSync(new URL("../fixtures/replays/" + name, import.meta.url).pathname, "utf8");

const quietTabs = (pages: Record<string, Snapshot> = {}, opened: string[] = []): PageBrowser => {
  const tabs = new Map<number, Snapshot>();
  let next = 1;
  return {
    quiet: true,
    open: async (url) => {
      opened.push(url);
      const p = pages[url];
      if (!p) return null;
      tabs.set(next, p);
      return next++;
    },
    read: async (t) => tabs.get(t) ?? null,
    click: async () => false,
    close: async (t) => void tabs.delete(t),
    wait: async () => undefined,
  };
};

// ---------- bunkerkc.com: codes in hidden parts and shadow roots ----------

/** The page's tree as the content script's builder gives it for an open shadow root: the shadow content under a "#shadow" child of its host. */
function withShadowRoots(node: SnapNode): SnapNode {
  const kids = node.children.map(withShadowRoots);
  const inside = kids.find((k) => k.attrs["data-shadow-content"] !== undefined);
  if (node.tag === "promo-popup" && inside) return { ...node, children: [{ tag: "#shadow", attrs: {}, children: inside.children }, ...kids.filter((k) => k !== inside)] };
  return { ...node, children: kids };
}

/** The same page for a reader that cannot enter shadow roots: that content is simply not there. */
function withoutShadowRoots(node: SnapNode): SnapNode {
  return { ...node, children: node.children.filter((k) => k.attrs["data-shadow-content"] === undefined).map(withoutShadowRoots) };
}

describe("replay: a product page that prints its codes in hidden parts and a shadow root (bunkerkc.com, PR #140)", () => {
  const URL_ = "https://hatshed.test/trail-cap-moss.html";
  const parsed = parseHtml(fixture("kc-hat-product.html"));

  it("the snapshot the model gets sees no code (the original miss), and a reader that skips shadow roots only finds the hidden slide", () => {
    const { root, title } = parsed;
    const snap = buildSnapshot(withoutShadowRoots(root), { url: URL_, title });
    expect(snap.text).not.toMatch(/KCMO15|KCSHADOW10/);
    expect(pageCodes(withoutShadowRoots(root)).map((c) => c.code)).toEqual(["KCMO15"]);
  });

  it("the page-codes reader finds the hidden-slide code and the one inside the shadow root", () => {
    const codes = pageCodes(withShadowRoots(parsed.root));
    expect(codes.map((c) => c.code).sort()).toEqual(["KCMO15", "KCSHADOW10"]);
    expect(codes.find((c) => c.code === "KCMO15")!.context).toMatch(/15% off/i);
    expect(codes.find((c) => c.code === "KCSHADOW10")!.context).toMatch(/10% off|first order/i);
  });

  const search: ProviderClient = {
    id: "anthropic",
    async *stream(req) {
      if (!req.webSearch) return;
      yield { type: "source", url: "https://deals.test/hatshed", page: "Hat Shed codes: WEB10" };
      yield { type: "text", delta: "WEB10 | https://deals.test/hatshed\n" };
    },
  };
  const control = (): Parameters<typeof runCouponJob>[0]["control"] => new AgentControl();

  it("on the cart, the codes the page showed are tested before any found online", async () => {
    const root = withShadowRoots(parsed.root);
    let cart: CartState = { total: 48, currency: "USD", codes: [], platform: "bigcommerce" };
    const off: Record<string, number> = { KCMO15: 40.8, KCSHADOW10: 43.2, WEB10: 43.2 };
    const page: CouponPage = {
      snapshot: async () => ({ url: "https://hatshed.test/cart.php", title: "Cart", text: "Your cart. Total $48.00", elements: [], truncated: false }),
      act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
      cart: {
        info: async () => cart,
        update: async (code) => {
          cart = { ...cart, total: off[code] ?? 48, codes: code ? [{ code, applicable: code in off }] : [] };
          return cart;
        },
        reload: async () => undefined,
      },
      storeCodes: async () => [],
      pageCodes: async () => pageCodes(root),
      meta: async () => ({ siteName: "Hat Shed" }),
    };
    const events: CouponEvent[] = [];
    const done = await runCouponJob({ page, provider: search, model: "m", control: control(), tabs: quietTabs(), allowBrowser: async () => false, askMore: async () => false, emit: (e) => void events.push(e) });
    const tried = events.flatMap((e) => (e.kind === "attempt" && !e.attempt.combo ? [e.attempt] : []));
    const firstTwo = tried.slice(0, 2).map((a) => a.code).sort();
    expect(firstTwo).toEqual(["KCMO15", "KCSHADOW10"]);
    expect(tried.slice(0, 2).every((a) => a.origin === "store")).toBe(true);
    expect(tried.findIndex((a) => a.code === "WEB10")).toBeGreaterThan(1);
    expect(done.summary).toContain("KCMO15");
  }, 60_000);

  it("on the product page (no coupon box) the message names the page's own codes", async () => {
    const root = withShadowRoots(parsed.root);
    const page: CouponPage = {
      snapshot: async () => htmlSnapshot(fixture("kc-hat-product.html"), URL_),
      act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
      cart: { info: async () => null, update: async () => null, reload: async () => undefined },
      storeCodes: async () => [],
      pageCodes: async () => pageCodes(root),
      meta: async () => ({ siteName: "Hat Shed" }),
    };
    const quiet: ProviderClient = { id: "anthropic", async *stream() { yield { type: "text", delta: "{}" }; } };
    const done = await runCouponJob({ page, provider: quiet, model: "m", control: control(), tabs: quietTabs(), allowBrowser: async () => false, askMore: async () => false, emit: () => undefined });
    expect(done.status).toBe("no_form");
    const shown = pageCodes(root).map((c) => c.code);
    expect(done.message).toContain(shownCodesLine(shown));
    expect(done.message).toMatch(/KCMO15/);
    expect(done.message).toMatch(/KCSHADOW10/);
  }, 30_000);
});

// ---------- sproos / shop.app: checkout hosted elsewhere ----------

describe("replay: a checkout hosted on shop.app, the store's own About page read first (sproos, PR #131)", () => {
  const CHECKOUT_URL = "https://shop.app/checkout/9/cn/abc";
  const checkout = htmlSnapshot(fixture("hosted-checkout.html"), CHECKOUT_URL);
  const home = htmlSnapshot(fixture("droplet-home.html"), "https://droplet.test/");
  const about = htmlSnapshot(fixture("droplet-about.html"), "https://droplet.test/pages/about");

  it("finds the real store from the checkout's links, not the hosting domain", () => {
    const links = checkout.elements.flatMap((e) => (e.href ? [e.href] : []));
    expect(links).toContain("https://droplet.test/cart");
    const m = identifyMerchant(CHECKOUT_URL, { siteName: "Droplet!", links });
    expect(m.domain).toBe("droplet.test");
    // With no usable link, or only unrelated ones, it stays on the host rather than guessing.
    expect(identifyMerchant(CHECKOUT_URL, { siteName: "Droplet!", links: ["https://www.paypal.com/help", "https://shop.app/terms"] }).domain).toBe("shop.app");
  });

  it("the store's own About page is read quietly and its FLASH30 is tested first", async () => {
    let cart: CartState = { total: 254.01, currency: "USD", codes: [], platform: "shopify" };
    const off: Record<string, number> = { FLASH30: 177.81, DROPLET10: 228.61 };
    const page: CouponPage = {
      snapshot: async () => checkout,
      act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
      cart: {
        info: async () => cart,
        update: async (code) => {
          cart = { ...cart, total: off[code] ?? 254.01, codes: code ? [{ code, applicable: code in off }] : [] };
          return cart;
        },
        reload: async () => undefined,
      },
      storeCodes: async () => [],
      meta: async () => ({ siteName: "Droplet!", links: checkout.elements.flatMap((e) => (e.href ? [e.href] : [])) }),
    };
    const asked: string[] = [];
    const search: ProviderClient = {
      id: "anthropic",
      async *stream(req) {
        if (!req.webSearch) return;
        asked.push(JSON.stringify(req));
        yield { type: "source", url: "https://deals.test/droplet", page: "Droplet codes: DROPLET10, CREATOR15" };
        yield { type: "text", delta: "DROPLET10 | https://deals.test/droplet\nCREATOR15 | https://deals.test/droplet\n" };
      },
    };
    const opened: string[] = [];
    const tabs = quietTabs({ "https://droplet.test/": home, "https://droplet.test/pages/about": about }, opened);
    const events: CouponEvent[] = [];
    const done = await runCouponJob({ page, provider: search, model: "m", control: new AgentControl(), tabs, allowBrowser: async () => false, askMore: async () => false, emit: (e) => void events.push(e) });
    const tried = events.flatMap((e) => (e.kind === "attempt" && !e.attempt.combo ? [e.attempt] : []));
    expect(opened).toContain("https://droplet.test/pages/about");
    // Read quietly: through the background page reader, which never shows a tab.
    expect(tabs.quiet).toBe(true);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((r) => r.includes("droplet.test") && !r.includes("/shop.app"))).toBe(true);
    expect(tried[0]).toMatchObject({ code: "FLASH30", origin: "store", sourceUrl: "https://droplet.test/pages/about" });
    expect(done.summary).toContain("FLASH30");
  }, 60_000);
});

// ---------- CARRY the FIRE: a stuck code, the best code put back, the store's own discount line ----------

/** A checkout page rendered from tests/fixtures/replays/carry-checkout.html. Waits are virtual ticks. */
function carryStore(o: { pct: Record<string, number>; base: number; shipping: { below: number; fee: number }; removeWorks: number }) {
  const template = fixture("carry-checkout.html");
  const money = (n: number): string => "$" + n.toFixed(2);
  let applied: string[] = [];
  let typed = "";
  let message = "";
  let removes = 0;
  let last: Snapshot | null = null;
  const discountOf = (c: string): number => Math.round(o.base * (o.pct[c] ?? 0)) / 100;
  const total = (): number => {
    const goods = Math.round((o.base - applied.reduce((s, c) => s + discountOf(c), 0)) * 100) / 100;
    return goods < o.shipping.below ? Math.round((goods + o.shipping.fee) * 100) / 100 : goods;
  };
  const render = (): Snapshot => {
    const html = template
      .replace("{{REMOVES}}", applied.map((c) => `<button type="button">Remove ${c}</button>`).join("\n"))
      .replace("{{MESSAGE}}", message)
      .replace("{{SUBTOTAL}}", money(o.base))
      .replace("{{DISCOUNTS}}", applied.map((c) => `<p>Discount</p><p>${c}</p><p>− ${money(discountOf(c))}</p>`).join("\n"))
      .replace("{{TOTAL}}", money(total()));
    return (last = htmlSnapshot(html, "https://carry.test/checkout"));
  };
  const nameOf = (ref: string): string => last?.elements.find((e) => e.ref === ref)?.name ?? "";
  const page: CouponPage & { applied(): string[] } = {
    applied: () => applied,
    snapshot: async () => render(),
    async act(a: Action): Promise<ActionResult> {
      const ok = { ok: true, action: a.type, message: "ok" };
      if (a.type === "type") {
        typed = a.text;
        message = "";
      }
      if (a.type === "click") {
        const name = nameOf(a.ref);
        if (name === "Apply") {
          if (o.pct[typed]) {
            applied = [typed];
            message = "";
          } else message = `Sorry, ${typed} isn't a valid code.`;
        } else if (name.startsWith("Remove ") && removes++ < o.removeWorks) applied = applied.filter((c) => c !== name.slice(7));
      }
      return ok;
    },
    cart: { info: async () => null, update: async () => null, reload: async () => undefined },
    storeCodes: async () => [],
    meta: async () => ({ siteName: "Carry" }),
  };
  return page;
}

describe("replay: an earlier code sticks, the best one is still put on, the store's own discount is reported (CARRY the FIRE, PR #171 and #172)", () => {
  const codes = (...list: string[]) => list.map((code) => ({ code, origin: "verified" as const, sourceUrl: "https://deals.test/" }));
  const run = () => {
    // WELCOME20 is the best; SAVE5 goes on after it and its remove control then does nothing (only the first press works).
    const p = carryStore({ pct: { WELCOME20: 20, SAVE5: 5 }, base: 173.96, shipping: { below: 150, fee: 10.33 }, removeWorks: 1 });
    return runCouponSearch({ page: p, codes: codes("WELCOME20", "SAVE5", "NOPE"), settleMs: 300, maxSettleMs: 300, reapplyRetryMs: 0 }).then((out) => ({ out, p }));
  };

  it("reads the store's own discount line from the saved checkout markup", async () => {
    const p = carryStore({ pct: { WELCOME20: 20 }, base: 173.96, shipping: { below: 150, fee: 10.33 }, removeWorks: 1 });
    await p.act({ type: "type", ref: "e1", text: "WELCOME20" } as Action);
    const before = await p.snapshot();
    const apply = before.elements.find((e) => e.name === "Apply")!;
    await p.act({ type: "click", ref: apply.ref } as Action);
    const after = await p.snapshot();
    expect(after.elements.map((e) => e.name)).toContain("Remove WELCOME20");
    expect(readDiscount(after.text, "WELCOME20")).toBe(34.79);
  });

  it("puts WELCOME20 back at the end although SAVE5 would not come off", async () => {
    const { out, p } = await run();
    expect(out.attempts.map((a) => a.code)).toEqual(["WELCOME20", "SAVE5"]);
    expect(out.note).toContain("I pressed its remove control");
    expect(out.best?.code).toBe("WELCOME20");
    expect(out.applied).toBe(true);
    expect(p.applied()).toEqual(["WELCOME20"]);
  });

  it("the summary gives the store's own discount line, not the smaller drop in the total", async () => {
    const { out } = await run();
    expect(out.best).toMatchObject({ code: "WELCOME20", total: 149.5, saving: 24.46, discount: 34.79 });
    const text = couponSummary(out);
    expect(text).toContain("the store takes **$34.79** off with it (20% off)");
    expect(text).not.toContain("14%");
    expect(text).toContain("It's applied to your cart");
  });
});
