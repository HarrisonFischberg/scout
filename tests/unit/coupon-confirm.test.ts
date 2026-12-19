// Coupon plan step 9 (the last one): "A code can pass the cart and fail at
// checkout ('already used'). Confirm the winner at checkout when one is
// reachable; if it fails there, try the next best." Synthetic stores and codes
// only. Nothing is typed outside the checkout's coupon box, and no order, pay
// or wallet control is ever pressed.
import { describe, expect, it } from "vitest";
import { AgentControl } from "../../src/agent/control";
import type { Action, ActionResult } from "../../src/actions/executor";
import { confirmAtCheckout, looksLikeCheckout, MAX_CHECKOUT_FALLBACKS, readAtCheckout } from "../../src/coupons/confirm";
import { couponSummary, openCouponTester, type CartState, type CheckoutCheck, type CouponAttempt, type CouponOutcome } from "../../src/coupons/finder";
import { runCouponJob, type CouponEvent } from "../../src/coupons/job";
import { REFUSED_KEY } from "../../src/coupons/priority";
import { WORKED_KEY } from "../../src/coupons/memory";
import type { CouponPage } from "../../src/coupons/tab-page";
import type { ProviderClient } from "../../src/providers";
import type { SnapElement, Snapshot } from "../../src/snapshot/snapshot";
import { lostSummary, parseProgress } from "../../src/server/coupon-host";

const el = (ref: string, name: string, more: Partial<SnapElement> = {}): SnapElement => ({ ref, tag: "button", role: "button", name, ...more });
const CART_URL = "https://shop.test/cart";
const CHECKOUT_URL = "https://shop.test/checkouts/c1";
// Controls that must never be pressed: express wallets and the order button.
const NEVER = new Set(["c1", "c3", "k5", "k6", "k7"]);

interface StoreOpts {
  /** Codes the checkout takes, and what each takes off. */
  takes?: Record<string, number>;
  /** A code already on the order when checkout opens (carried over from the cart). */
  carried?: string;
  /** Lines the checkout shows when it opens. */
  shows?: string;
  /** The store's words when it refuses a code typed at checkout. */
  says?: Record<string, string>;
  /** Shows the code with no amount. */
  bare?: boolean;
  checkoutHref?: string;
  signIn?: boolean;
  /** Called when Check out is pressed. */
  onCheckout?: () => void;
}

/** A cart with the winner on and a Check out button, and a checkout with a coupon box, contact and address fields, and a Pay button. */
function store(o: StoreOpts = {}) {
  const acts: Action[] = [];
  let where: "cart" | "checkout" | "login" = "cart";
  let applied: string | null = o.carried ?? null;
  let typed = "";
  let message = o.shows ?? "";
  const takes = o.takes ?? {};
  const cart: Snapshot = {
    url: CART_URL,
    title: "Your cart",
    text: "Your cart\nSynthetic hat $100.00\nWIN20 −$20.00\nTotal $80.00",
    elements: [el("c1", "Shop Pay"), el("c2", "Check out", o.checkoutHref ? { tag: "a", role: "link", href: o.checkoutHref } : {}), el("c3", "PayPal Checkout")],
    truncated: false,
  };
  const checkout = (): Snapshot => {
    const off = applied ? (takes[applied] ?? 0) : 0;
    const line = applied ? (o.bare ? "Discount " + applied + "\n" : applied + " −$" + off.toFixed(2) + "\n") : "";
    return {
      url: CHECKOUT_URL,
      title: "Checkout - Synthetic Shop",
      text: "Contact\nShipping address\nOrder summary\nSynthetic hat $100.00\nSubtotal $100.00\n" + line + (message ? message + "\n" : "") + "Total $" + (100 - off).toFixed(2),
      elements: [
        el("k1", "Email", { tag: "input", role: "textbox", type: "email" }),
        el("k2", "Address", { tag: "input", role: "textbox", type: "text" }),
        el("k3", "Discount code", { tag: "input", role: "textbox", type: "text" }),
        el("k4", "Apply"),
        el("k5", "Pay now"),
        el("k6", "Shop Pay"),
        el("k7", "Place order"),
      ],
      truncated: false,
    };
  };
  const login: Snapshot = {
    url: "https://shop.test/account/login",
    title: "Sign in",
    text: "Sign in to check out. Enter your email and password to continue to your order.",
    elements: [el("l1", "Email", { tag: "input", role: "textbox", type: "email" }), el("l2", "Password", { tag: "input", role: "textbox", type: "password", redacted: true }), el("l3", "Sign in")],
    truncated: false,
  };
  const page: Pick<CouponPage, "snapshot" | "act"> = {
    snapshot: async () => (where === "cart" ? (o.checkoutHref?.startsWith("#") && acts.some((a) => a.type === "click") ? { ...cart, url: CART_URL + o.checkoutHref } : cart) : where === "login" ? login : checkout()),
    act: async (a: Action): Promise<ActionResult> => {
      acts.push(a);
      if (a.type === "click" && a.ref === "c2") {
        o.onCheckout?.();
        if (!o.checkoutHref?.startsWith("#")) where = o.signIn ? "login" : "checkout";
      }
      if (a.type === "type" && a.ref === "k3") typed = a.text.toUpperCase();
      if (a.type === "click" && a.ref === "k4" && typed) {
        if (takes[typed] !== undefined) {
          applied = typed;
          message = "";
        } else message = o.says?.[typed] ?? "Enter a valid discount code.";
      }
      return { ok: true, action: a.type, message: "ok" } as ActionResult;
    },
  };
  return {
    acts,
    cart,
    page,
    applied: () => applied,
    clicks: () => acts.flatMap((a) => (a.type === "click" ? [a.ref] : [])),
    typedInto: () => acts.flatMap((a) => (a.type === "type" ? [a.ref] : [])),
  };
}

const win = (code: string, saving: number, origin: CouponAttempt["origin"] = "verified"): CouponAttempt => ({ code, origin, total: 100 - saving, saving, accepted: null, note: "" });
const WIN20 = win("WIN20", 20);

function confirm(s: ReturnType<typeof store>, others: CouponAttempt[] = [], more: { stopped?: () => boolean; blocked?: () => Promise<string | null> } = {}) {
  const traces: string[] = [];
  return {
    traces,
    run: () =>
      confirmAtCheckout({
        page: s.page,
        from: s.cart,
        best: WIN20,
        others,
        open: () => openCouponTester(s.page as CouponPage),
        stopped: more.stopped ?? (() => false),
        ...(more.blocked ? { blocked: more.blocked } : {}),
        trace: (t) => void traces.push(t),
        pollMs: 1,
        timeoutMs: 200,
      }),
  };
}

/** No click on a wallet, pay or order control; nothing typed anywhere but the coupon box. */
function safe(s: ReturnType<typeof store>): void {
  expect(s.clicks().filter((r) => NEVER.has(r))).toEqual([]);
  expect(s.typedInto().filter((r) => r !== "k3")).toEqual([]);
}

describe("reading the winner at checkout", () => {
  it("tells on, listed, refused and missing apart", () => {
    expect(readAtCheckout("Subtotal $100.00\nWIN20 −$20.00\nTotal $80.00", "WIN20")).toEqual({ state: "on", discount: 20 });
    expect(readAtCheckout("Subtotal $100.00\nDiscount WIN20\nTotal $80.00", "WIN20")).toEqual({ state: "listed" });
    expect(readAtCheckout("WIN20\nThis discount code has already been used.\nTotal $100.00", "WIN20")).toEqual({ state: "refused", message: "This discount code has already been used." });
    expect(readAtCheckout("WIN20 can't be used with this order.\nTotal $100.00", "WIN20")).toMatchObject({ state: "refused" });
    expect(readAtCheckout("Subtotal $100.00\nTotal $100.00", "WIN20")).toEqual({ state: "missing" });
  });

  it("knows a page that is already a checkout", () => {
    expect(looksLikeCheckout({ url: "https://shop.test/checkouts/cn/abc", title: "" })).toBe(true);
    expect(looksLikeCheckout({ url: "https://shop.test/checkout", title: "" })).toBe(true);
    expect(looksLikeCheckout({ url: "https://checkout.shop.test/x", title: "" })).toBe(true);
    expect(looksLikeCheckout({ url: "https://shop.test/x", title: "Checkout - Shop" })).toBe(true);
    expect(looksLikeCheckout({ url: "https://shop.test/cart", title: "Your cart" })).toBe(false);
  });
});

describe("confirming the winner at checkout", () => {
  it("confirms a winner whose discount shows at checkout, and types nothing", async () => {
    const s = store({ carried: "WIN20", takes: { WIN20: 20 } });
    const c = confirm(s);
    const r = await c.run();
    expect(r).toEqual({ result: "confirmed", refused: [], code: "WIN20", origin: "verified", saving: 20 });
    expect(s.clicks()).toEqual(["c2"]);
    expect(s.typedInto()).toEqual([]);
    expect(c.traces).toEqual(["coupons:confirm press", "coupons:confirm opened", "coupons:confirm read on", "coupons:confirm result confirmed"]);
  });

  it("puts the winner on in the checkout's coupon box when it is missing there", async () => {
    const s = store({ takes: { WIN20: 20 } });
    const r = await confirm(s).run();
    expect(r).toMatchObject({ result: "reapplied", code: "WIN20", saving: 20, refused: [] });
    expect(s.applied()).toBe("WIN20");
    expect(s.typedInto()).toEqual(["k3"]);
    safe(s);
  });

  it("applies the next best when the checkout refuses the winner, and records the store's words", async () => {
    const s = store({ takes: { NEXT10: 10 }, says: { WIN20: "This discount code has already been used." } });
    const r = await confirm(s, [win("MID15", 15), win("NEXT10", 10, "guess")]).run();
    expect(r).toEqual({
      result: "replaced",
      code: "NEXT10",
      origin: "guess",
      saving: 10,
      baseline: 100,
      refused: [{ code: "WIN20", message: "This discount code has already been used." }, { code: "MID15", message: "Enter a valid discount code." }],
    });
    expect(s.applied()).toBe("NEXT10");
    safe(s);
  });

  it("tries at most three more codes, and says when none stuck", async () => {
    const s = store({ shows: "WIN20\nThis discount code has already been used." });
    const others = ["A10", "B9", "C8", "D7", "E6"].map((code, i) => win(code, 10 - i));
    const r = await confirm(s, others).run();
    expect(r.result).toBe("refused");
    expect(r.refused.map((x) => x.code)).toEqual(["WIN20", "A10", "B9", "C8"]);
    expect(r.refused[0]?.message).toBe("This discount code has already been used.");
    expect(MAX_CHECKOUT_FALLBACKS).toBe(3);
    expect(s.applied()).toBeNull();
    safe(s);
  });

  it("does not go on to other codes when the winner did not take and the store said nothing", async () => {
    const s = store({ says: { WIN20: "" } });
    const r = await confirm(s, [win("NEXT10", 10)]).run();
    expect(r).toEqual({ result: "missing", refused: [] });
    expect(s.acts.some((a) => a.type === "type" && a.text === "NEXT10")).toBe(false);
  });

  it("does not type a code the checkout lists without an amount", async () => {
    const s = store({ carried: "WIN20", takes: { WIN20: 20 }, bare: true });
    expect(await confirm(s).run()).toMatchObject({ result: "unclear", code: "WIN20" });
    expect(s.typedInto()).toEqual([]);
  });

  it("keeps the cart result when checkout asks for sign-in, and types nothing", async () => {
    const s = store({ signIn: true, takes: { WIN20: 20 } });
    const c = confirm(s);
    expect(await c.run()).toEqual({ result: "not_checked", why: "sign_in", refused: [] });
    expect(s.typedInto()).toEqual([]);
    expect(c.traces).toContain("coupons:confirm not-checked sign_in");
  });

  it("stops when Stop is pressed while checkout opens, or between codes", async () => {
    let stopped = false;
    const s = store({ takes: { WIN20: 20 }, onCheckout: () => (stopped = true) });
    expect(await confirm(s, [], { stopped: () => stopped }).run()).toEqual({ result: "not_checked", why: "stopped", refused: [] });
    expect(s.typedInto()).toEqual([]);

    let typedWinner = false;
    const t = store({ takes: { NEXT10: 10 }, says: { WIN20: "This discount code has already been used." } });
    const act = t.page.act;
    t.page.act = async (a) => {
      if (a.type === "type" && a.text === "WIN20") typedWinner = true;
      return act(a);
    };
    const r = await confirm(t, [win("NEXT10", 10)], { stopped: () => typedWinner }).run();
    expect(r).toEqual({ result: "not_checked", why: "stopped", refused: [{ code: "WIN20", message: "This discount code has already been used." }] });
    expect(t.acts.some((a) => a.type === "type" && a.text === "NEXT10")).toBe(false);
  });

  it("does nothing on a checkout site Scout may not use", async () => {
    const s = store({ takes: { WIN20: 20 } });
    expect(await confirm(s, [], { blocked: async () => "pay.test is blocked in Settings." }).run()).toEqual({ result: "not_checked", why: "blocked", refused: [] });
    expect(s.typedInto()).toEqual([]);
  });

  it("does not count an in-page link as reaching checkout", async () => {
    const s = store({ carried: "WIN20", takes: { WIN20: 20 }, checkoutHref: "#checkout" });
    expect(await confirm(s).run()).toMatchObject({ result: "not_checked", why: "no_page" });
  });
});

describe("the summary after checking at checkout", () => {
  const outcome = (checkout?: CheckoutCheck, best: CouponAttempt = WIN20): CouponOutcome => ({
    status: "done",
    method: "page",
    baseline: 100,
    currency: "$",
    attempts: [best],
    best,
    applied: true,
    untested: 0,
    message: "",
    ...(checkout ? { checkout } : {}),
  });
  const head = "I tested **1 code**. **WIN20** is the best: your total drops from **$100.00** to **$80.00** (you save $20.00, 20% off). ";

  it("says confirmed only when the checkout showed it", () => {
    expect(couponSummary(outcome({ result: "confirmed", refused: [], code: "WIN20", saving: 20 }))).toBe(
      head + "I checked it at checkout and it's still applied. Nothing was bought, and none of your details were filled in.",
    );
    expect(couponSummary(outcome({ result: "confirmed", refused: [], code: "WIN20", saving: 15 }))).toContain("still applied. The checkout shows **$15.00** off with it.");
    expect(couponSummary(outcome())).toBe(head + "It's applied to your cart, and I didn't go to checkout.");
  });

  it("names the code the checkout refused, the store's words, and the code now applied", () => {
    expect(
      couponSummary(outcome({ result: "replaced", refused: [{ code: "WIN20", message: "This discount code has already been used." }], code: "NEXT10", origin: "guess", saving: 10, baseline: 100 })),
    ).toBe(
      head +
        "At checkout the store didn't take **WIN20** (the store said: “This discount code has already been used.”), so I applied **NEXT10** there instead: it takes off **$10.00** (10% off). Nothing was bought, and none of your details were filled in. **NEXT10** was a guess, not a code posted online.",
    );
    expect(couponSummary(outcome({ result: "refused", refused: [{ code: "WIN20" }, { code: "A10" }] }))).toBe(
      head + "It worked in your cart, but at checkout the store didn't take **WIN20** and **A10**, so no code is applied there. Nothing was bought, and none of your details were filled in.",
    );
    expect(couponSummary(outcome({ result: "reapplied", refused: [], code: "WIN20", saving: 20 }))).toContain(
      "At checkout it wasn't on the order, so I entered it in the checkout's coupon box and it's applied there now.",
    );
  });

  it("says plainly why it was not checked", () => {
    expect(couponSummary(outcome({ result: "not_checked", why: "sign_in", refused: [] }))).toBe(
      head + "It's applied to your cart, but I didn't check it at checkout: the checkout page asks you to sign in first. Nothing was bought, and none of your details were filled in.",
    );
    expect(couponSummary(outcome({ result: "not_checked", why: "stopped", refused: [] }))).toContain("I didn't check it at checkout: you pressed Stop.");
    expect(couponSummary(outcome({ result: "not_checked", why: "captcha", refused: [] }))).toContain("I didn't check it at checkout: the checkout page asked for a CAPTCHA.");
    expect(couponSummary(outcome({ result: "missing", refused: [] }))).toContain("so enter **WIN20** in the checkout's coupon box before you pay.");
    expect(couponSummary(outcome({ result: "unclear", refused: [], code: "WIN20" }))).toContain("At checkout I saw **WIN20** listed but couldn't read its discount there, so check it before you pay.");
  });
});

describe("a whole run that checks its winner at checkout", () => {
  const quiet: ProviderClient = {
    id: "anthropic",
    async *stream() {
      yield { type: "text", delta: "{}" };
    },
  };
  const memory = () => {
    const data: Record<string, unknown> = {};
    return { data, get: async (k: string) => (k in data ? { [k]: data[k] } : {}), set: async (items: Record<string, unknown>) => void Object.assign(data, items) };
  };
  /** A cart API cart with a Check out button; the checkout it opens shows `checkoutText` for the code on. */
  function shop(start: string, checkoutLine: (code: string | null) => string, opts: { checkoutLink?: string } = {}) {
    let cart: CartState = { total: 100, currency: "USD", codes: [], platform: "bigcommerce" };
    const off: Record<string, number> = { WIN20: 80, NEXT10: 90 };
    let where = start;
    const clicks: string[] = [];
    const typed: string[] = [];
    const page: CouponPage = {
      snapshot: async () => {
        const code = cart.codes[0]?.code ?? null;
        if (where === CHECKOUT_URL || where.includes("/checkouts/"))
          return {
            url: where,
            title: "Checkout",
            text: "Contact\nShipping address\nOrder summary\nSynthetic hat, one size, camo $100.00\nSubtotal $100.00\n" + checkoutLine(code) + "\nTotal $" + cart.total.toFixed(2),
            elements: [el("k1", "Email", { tag: "input", role: "textbox", type: "email" }), el("k2", "Address", { tag: "input", role: "textbox", type: "text" }), el("k5", "Pay now"), el("k6", "Shop Pay"), ...(opts.checkoutLink ? [el("k9", opts.checkoutLink, { tag: "a", role: "link", href: "/checkout" })] : [])],
            truncated: false,
          };
        return { url: CART_URL, title: "Cart", text: "Your cart. Synthetic hat\nTotal $" + cart.total.toFixed(2), elements: [el("c1", "Shop Pay"), el("c2", "Check out"), el("c3", "Place order")], truncated: false };
      },
      act: async (a) => {
        if (a.type === "click") {
          clicks.push(a.ref);
          if (a.ref === "c2") where = CHECKOUT_URL;
        }
        if (a.type === "type") typed.push(a.ref);
        return { ok: true, action: a.type, message: "ok" };
      },
      cart: {
        info: async () => cart,
        update: async (code) => {
          cart = { ...cart, total: off[code] ?? 100, codes: code ? [{ code, applicable: code in off }] : [] };
          return cart;
        },
        reload: async () => undefined,
      },
      storeCodes: async () => [],
      pageCodes: async () => [
        { code: "WIN20", context: "Take 20% off with WIN20" },
        { code: "NEXT10", context: "Take 10% off with NEXT10" },
      ],
      meta: async () => ({ siteName: "Synthetic Shop" }),
    };
    return { page, clicks, typed };
  }
  const run = (page: CouponPage, events: CouponEvent[], storage?: ReturnType<typeof memory>) =>
    runCouponJob({
      page,
      provider: quiet,
      model: "m",
      control: new AgentControl(),
      tabs: { quiet: true, open: async () => null, read: async () => null, click: async () => false, close: async () => undefined, wait: async () => undefined },
      allowBrowser: async () => false,
      // "Use the best one" at the 30-code pause: the guesses are not all tested.
      askMore: async () => false,
      ...(storage ? { storage } : {}),
      emit: (e) => void events.push(e),
    });

  it("goes to checkout after applying the winner on the cart, confirms it, and says so", async () => {
    const s = shop(CART_URL, (code) => (code ? code + " −$20.00" : ""));
    const events: CouponEvent[] = [];
    const done = await run(s.page, events);
    expect(done.summary).toContain("**WIN20** is the best");
    expect(done.summary).toContain("I checked it at checkout and it's still applied. Nothing was bought, and none of your details were filled in.");
    expect(done.summary).not.toContain("I didn't go to checkout");
    expect(s.clicks).toEqual(["c2"]);
    expect(s.typed).toEqual([]);
    expect(events.some((e) => e.kind === "step" && e.phase === "checkout")).toBe(true);
    expect(events.some((e) => e.kind === "trace" && e.stage === "coupons:confirm result confirmed")).toBe(true);
  }, 60_000);

  it("remembers a winner the checkout refused as refused, not as worked", async () => {
    const s = shop(CART_URL, (code) => (code ? code + "\nThis discount code has already been used." : ""));
    const storage = memory();
    const done = await run(s.page, [], storage);
    // The cart API takes both codes again; the checkout page refuses each, so neither counts as applied there.
    expect(done.summary).toContain(
      "It worked in your cart, but at checkout the store didn't take **WIN20** (the store said: “This discount code has already been used.”) and **NEXT10** (the store said: “This discount code has already been used.”), so no code is applied there.",
    );
    expect(s.typed).toEqual([]);
    expect(Object.keys((storage.data[REFUSED_KEY] as Record<string, Record<string, number>>)["shop.test"] ?? {})).toContain("WIN20");
    const worked = (storage.data[WORKED_KEY] as Record<string, Array<{ code: string }>> | undefined)?.["shop.test"] ?? [];
    expect(worked.map((w) => w.code)).not.toContain("WIN20");
  }, 60_000);

  it("never presses Checkout again on a run that started on checkout", async () => {
    const s = shop(CHECKOUT_URL, (code) => (code ? code + " −$20.00" : ""), { checkoutLink: "Continue to checkout" });
    const events: CouponEvent[] = [];
    const done = await run(s.page, events);
    expect(done.summary).toContain("**WIN20** is the best");
    expect(s.clicks).toEqual([]);
    expect(events.some((e) => e.kind === "trace" && e.stage.startsWith("coupons:confirm press"))).toBe(false);
  }, 60_000);
});

describe("a worker restarted during the checkout check", () => {
  it("keeps the phase and says the run was checking at checkout", () => {
    const p = { tab_id: 1, conv: "c", started_at: 1, tried: 3, best: { code: "WIN20", saving: 20, currency: "USD" }, phase: "checkout" as const };
    expect(parseProgress({ "1": p })).toEqual([p]);
    expect(lostSummary(p)).toContain("It had applied WIN20 to your cart and was checking it at checkout.");
  });
});
