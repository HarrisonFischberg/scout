// Coupon finder: test the codes found online one at a time against the real
// cart, keep the best, and apply it. It never pays or places an order; it opens
// the store's Checkout page itself only when the coupon box is only there
// (goToCheckout), or to confirm a cart's winner there (confirm.ts). The try loop is
// plain code, not model-driven, so page content cannot steer it. It tests the
// codes it is given in order: remembered and found codes first, guesses
// (guesses.ts, owner decision 2026-10-19) only after the search ended.
//
// Two ways to test a code:
//   cart API - the store's own cart endpoint (Shopify /cart/update.js,
//              WooCommerce, BigCommerce), the same one its Apply button uses,
//              in the user's session. Fast and exact; can also try two codes
//              together where the store allows stacking.
//   page     - type the code in the page's coupon box, press Apply, read the total.
// The coupon box (or cart API) is opened before the web search, so a page
// with no way to test codes stops at once instead of after a long search.
// Codes are tested as the search finds them (`incoming`), not after it ends.
// Every code a search finds is tested, not just until the first saving; when
// none of them saves, the user is asked whether to search the web again.
import type { Action, ActionResult } from "../actions/executor";
import type { AgentControl } from "../agent/control";
import { detectCaptcha } from "../safety/classifier";
import type { SnapElement, Snapshot } from "../snapshot/snapshot";
import { CODE_RE, type CandidateOrigin, type CouponCandidate } from "./candidates";
import { STRONG_INPUT, findForm, isRejectLine, newLines, removeTarget, revealTargets, showsCode, storeReply, type FormHints, type StoreReply } from "./form";
import { groupByKind, KIND_LABEL, rejectKind, storeMessage, type RejectKind } from "./reasons";
import { formatMoney, readDiscount, readTotal } from "./money";
import { browserName } from "../platform";
import { bareHost } from "../permissions/gate";

export type { CouponCandidate } from "./candidates";

export interface CartState {
  /** Cart total in the store currency, already including any applied code. */
  total: number;
  currency: string | null;
  codes: Array<{ code: string; applicable: boolean }>;
  /** Whose cart API answered: "shopify", "woocommerce", "bigcommerce". */
  platform?: string;
}

/** The store's own cart API (Shopify), reached through the content script. */
export interface CartApi {
  info(): Promise<CartState | null>;
  update(discount: string): Promise<CartState | { rateLimited: true } | null>;
  reload(): Promise<void>;
}

export interface CouponPage {
  snapshot(): Promise<Snapshot>;
  act(action: Action): Promise<ActionResult>;
  cart?: CartApi;
}

export interface CouponAttempt {
  /** The code, or "A,B" for two codes applied together. */
  code: string;
  origin: CandidateOrigin;
  sourceUrl?: string;
  /** Words from the source page around the code. */
  context?: string;
  conditions?: string;
  /** Set when `code` is two codes applied together. */
  combo?: string[];
  /** Total after applying the code, or null if unreadable. */
  total: number | null;
  /** Baseline total minus this total; 0 means no saving. */
  saving: number | null;
  /** What the store's own discount line says the code takes off, when the page shows one. */
  discount?: number;
  /** Cart API: whether the store accepted the code. Page path: unknown (null). */
  accepted: boolean | null;
  note: string;
  /** The store's own words when it turned the code down, and their group. */
  message?: string;
  kind?: RejectKind;
}

export type CouponStatus = "done" | "no_form" | "no_codes" | "search_failed" | "captcha" | "stopped" | "rate_limited" | "error";

// Plain-language status line for the popup; never shows the internal code.
export function couponStatusText(status: CouponStatus): string {
  switch (status) {
    case "done": return "Coupon search finished.";
    case "no_form": return "Coupon search stopped: no coupon box on this page.";
    case "no_codes": return "Coupon search found no codes posted online.";
    case "search_failed": return "Coupon search could not search the web.";
    case "captcha": return "Coupon search stopped at a CAPTCHA.";
    case "stopped": return "Coupon search stopped.";
    case "rate_limited": return "Coupon search paused: the store asked to slow down.";
    case "error": return "Coupon search failed. Nothing was ordered.";
  }
}

export interface CouponOutcome {
  status: CouponStatus;
  /** "page" (coupon box) or the store platform whose cart API was used. */
  method: string | null;
  baseline: number | null;
  /** As the store prints it ("$", "€") or an ISO code from its cart API. */
  currency?: string;
  /** Why testing ended early, for the summary. */
  note?: string;
  attempts: CouponAttempt[];
  best?: CouponAttempt;
  /** True when the best code was applied and a fresh read confirmed the total. */
  applied: boolean;
  /** How re-applying the winner went, for the debug log. */
  reapplied?: "first" | "retry" | "failed";
  /** Codes left untested because the user stopped between batches. */
  untested: number;
  /** True when the user asked for more codes and none could be found. */
  exhausted?: boolean;
  /** What checkout showed after the winner was applied on the cart (src/coupons/confirm.ts); absent when checkout was not tried. */
  checkout?: CheckoutCheck;
  message: string;
}

/**
 * The winner, read again at checkout (coupon plan step 9: "a code can pass the
 * cart and fail at checkout"). Codes and amounts only, never page text, except
 * the store's own refusal words, which are shown to the user.
 */
export interface CheckoutCheck {
  /**
   * confirmed: the winner's discount shows at checkout. reapplied: it was not
   * on the order, and the checkout's coupon box took it. replaced: the
   * checkout refused it and took the next best. refused: it took none.
   * missing: the code was not on the order and could not be put on. unclear:
   * listed, but no discount could be read. not_checked: see `why`.
   */
  result: "confirmed" | "reapplied" | "replaced" | "refused" | "missing" | "unclear" | "not_checked";
  why?: "sign_in" | "captcha" | "no_page" | "blocked" | "stopped" | "unreadable";
  /** Codes the checkout did not take after they worked in the cart, in the order tried, with the store's words when it said any. */
  refused: Array<{ code: string; message?: string }>;
  /** The code on the order at checkout, where it came from, and what the checkout takes off with it (when read). */
  code?: string;
  origin?: CandidateOrigin;
  saving?: number;
  /** The checkout's total before that code (replaced), for its percentage. */
  baseline?: number;
}

/** Most codes one run tests, across all its searches. */
export const MAX_TOTAL = 140;
/** Pairs tried on top of the best single code, on stores whose cart API allows stacking. */
const MAX_COMBOS = 2;
const STOPWORDS = new Set(["NONE", "N/A", "CODE", "CODES", "COUPON", "SORRY", "NOTE", "THE", "AND"]);

/** Candidate codes from free text: one per token, upper-cased, deduped, capped. */
export function parseCodes(text: string, max = 10): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,;:()[\]"'`*]+/)) {
    const tok = raw.replace(/^[-.]+|[-.]+$/g, "");
    if (tok !== tok.toUpperCase() || !/[A-Z]/.test(tok) || !CODE_RE.test(tok) || STOPWORDS.has(tok)) continue;
    if (!out.includes(tok)) out.push(tok);
    if (out.length >= max) break;
  }
  return out;
}

/** Last order total on the page that is not a subtotal, in the store's currency. */
export function parseTotal(text: string): number | null {
  return readTotal(text)?.amount ?? null;
}

/** Savings under this are rounding or a free item, not a coupon: 10 cents, or 0.25% of the total if more. */
export const tinySaving = (baseline: number): number => Math.max(0.1, baseline * 0.0025);

/** Largest positive saving among accepted (or not rejected) codes; the earliest wins ties. */
export function bestOf(attempts: CouponAttempt[]): CouponAttempt | undefined {
  let best: CouponAttempt | undefined;
  for (const a of attempts) {
    if (a.accepted === false) continue;
    if (a.saving !== null && a.saving > 0 && (!best || a.saving > (best.saving ?? 0))) best = a;
  }
  return best;
}

export interface TryResult {
  total: number | null;
  accepted: boolean | null;
  note?: string;
  captcha?: boolean;
  rateLimited?: boolean;
  /** No further code can be measured on this page; `note` says why. */
  halt?: boolean;
  /** The store's own words when it turned the code down. */
  message?: string;
  /** The store's own discount line for the code, when the page shows one. */
  discount?: number;
}

/** A way to test codes on the user's cart: the store's cart API or its coupon box. */
export interface CouponTester {
  method: string;
  baseline: number | null;
  currency?: string;
  tryCode(code: string): Promise<TryResult>;
  /** Cart APIs: several codes at once ("A,B"); accepted only when the store takes all of them. */
  tryCombo?(codes: string[]): Promise<TryResult>;
  /** Applies one code (or "" to clear) and returns the confirmed total. `want`: the total this code gave when it was tested. */
  apply(code: string, want?: number, quick?: boolean): Promise<number | null>;
  /** The store's own discount line for `code` as the page shows it now, or null. */
  discount?(code: string): Promise<number | null>;
  /** Leaves the cart as the user expects: winner applied, or original codes back. */
  finish(winner: string | null): Promise<void>;
  /** Puts the original codes back and says whether the total is still the baseline; false when the cart changed during the run. */
  unchanged?(): Promise<boolean>;
}

export interface TesterError {
  error: CouponStatus;
  message: string;
}

// Owner choice 2026-10-17: codes are still tested through the cart API (fast
// and exact), but the winner goes in through the page's own coupon box, typed
// and pressed where the user can watch. Confirmed through the cart API; null
// when the page has no usable box or the store did not take the code, and the
// caller then applies it through the API as before.
const PAGE_APPLY_MS = 6000;
async function applyOnPage(page: CouponPage, cart: CartApi, code: string, original: string): Promise<number | null> {
  // Take the last tested code off first, so the page's Apply is what puts the winner on.
  const reset = await cart.update(original);
  if (!reset || "rateLimited" in reset) return null;
  const snap = await page.snapshot();
  const form = findForm(snap);
  if (!form) return null;
  if (!(await page.act({ type: "type", ref: form.input.ref, text: code, clear: true })).ok) return null;
  // Some stores enable Apply only once a code is typed.
  const ready = findForm(await page.snapshot());
  if (!ready?.apply || ready.apply.disabled) return null;
  if (!(await page.act({ type: "click", ref: ready.apply.ref })).ok) return null;
  for (let waited = 0; waited < PAGE_APPLY_MS; waited += POLL_MS) {
    await page.act({ type: "wait", ms: POLL_MS }).catch(() => null);
    const now = await cart.info().catch(() => null);
    if (now && typeof now.total === "number" && now.codes.some((c) => c.applicable && c.code.toUpperCase() === code.toUpperCase())) return now.total;
  }
  return null;
}

async function cartTester(cart: CartApi, page?: CouponPage): Promise<CouponTester | TesterError | null> {
  const start = await cart.info();
  // Only a real cart (numeric total) counts; anything else falls back to the page path.
  if (!start || typeof start.total !== "number" || !Array.isArray(start.codes)) return null;
  // Nothing to lower: an empty cart, or one whose price the store sets at checkout.
  if (start.total <= 0) {
    return { error: "error", message: "The cart total is " + formatMoney(0, start.currency) + ", so no code could lower it. Add an item to the cart first." };
  }
  const original = start.codes.map((c) => c.code).join(",");
  const outcome = (r: CartState | { rateLimited: true } | null, asked: string[]): TryResult => {
    if (!r) return { total: null, accepted: null, note: "The store did not answer." };
    if ("rateLimited" in r) return { total: null, accepted: null, rateLimited: true, note: "The store asked to slow down." };
    const accepted = asked.every((code) => r.codes.find((c) => c.code.toUpperCase() === code.toUpperCase())?.applicable === true);
    return { total: r.total, accepted };
  };
  return {
    method: start.platform ?? "shopify",
    baseline: start.total,
    ...(start.currency ? { currency: start.currency } : {}),
    async tryCode(code) {
      return outcome(await cart.update(code), [code]);
    },
    async tryCombo(codes) {
      return outcome(await cart.update(codes.join(",")), codes);
    },
    async apply(code) {
      // A pair ("A,B") has no single box entry: it goes through the API.
      if (page && !code.includes(",")) {
        const total = await applyOnPage(page, cart, code, original).catch(() => null);
        if (total !== null) return total;
      }
      const r = await cart.update(code);
      return r && !("rateLimited" in r) ? r.total : null;
    },
    async finish(winner) {
      if (winner === null) await cart.update(original);
      // The cart page shows stale totals after API changes; reload it.
      await cart.reload();
    },
    async unchanged() {
      const r = await cart.update(original);
      // No answer or slow down: unknown, so the re-apply check below decides as before.
      if (!r || "rateLimited" in r) return true;
      return Math.abs(r.total - start.total) <= EPS;
    },
  };
}

/** How long to wait for a store after pressing Apply (or a toggle), and how often to look. */
export interface SettleTimes {
  /** With no word from the store, a code that changed nothing is judged after this. */
  quietMs: number;
  /** Upper bound while the store says it is working or that the code applied. */
  maxMs: number;
}
const POLL_MS = 300;
const MIN_QUIET_MS = 600;
const CHECKOUT_CONTROL = /\bcheck\s*out\b/i;
const CART_PAGE = /\b(?:cart|bag|basket)\b/i;

/**
 * Why no code can be tested here. Many stores (headless and drawer-only
 * Shopify fronts among them) take codes only on the checkout page; a cart
 * page with a Checkout button says so, so the user knows where to go.
 */
export function noBoxMessage(snap: Snapshot): string {
  const checkout = snap.elements.some((e) => (e.tag === "button" || e.role === "button" || e.role === "link" || e.tag === "a") && CHECKOUT_CONTROL.test(e.name));
  const onCart = CART_PAGE.test(snap.title) || CART_PAGE.test(snap.url) || /openCart|cart=/i.test(snap.url);
  if (checkout && onCart) {
    return "No coupon box on this cart. This store takes codes on its checkout page: open Checkout (nothing is bought until you confirm there) and run Find coupons again.";
  }
  return "No coupon box found on this page. Open the cart or checkout page first.";
}
// Express wallets open a payment sheet, not the checkout page: never pressed.
const EXPRESS_PAY = /\b(?:express|shop\s*pay|paypal|apple\s*pay|google\s*pay|g\s*pay|amazon|venmo|klarna|afterpay|affirm|sezzle|zip|meta\s*pay|link)\b/i;

/**
 * The store's own Checkout control on a cart with no coupon box (owner's
 * choice 2026-10-17: Scout goes to checkout itself when the box is only
 * there), or null. Only a plain "Checkout" / "Check out" / "Continue to
 * checkout" control; never an express wallet, a payment or order button.
 */
export function checkoutTarget(snap: Snapshot): SnapElement | null {
  if (snap.couponDialog && !CART_PAGE.test(snap.title + " " + snap.url + " " + snap.text)) return null;
  const ok = (e: SnapElement): boolean =>
    (e.tag === "button" || e.role === "button" || e.role === "link" || e.tag === "a") &&
    !e.disabled &&
    e.name.length <= 40 &&
    CHECKOUT_CONTROL.test(e.name) &&
    !EXPRESS_PAY.test(e.name + " " + (e.href ?? "")) &&
    !/\b(?:pay|place|order|buy|purchase|confirm|complete)\b/i.test(e.name);
  const all = snap.elements.filter(ok);
  // "Checkout" itself first, then longer wordings ("Continue to checkout").
  return all.find((e) => /^\W*check\s*out\W*$/i.test(e.name.trim())) ?? all[0] ?? null;
}

export type CheckoutStep = { ok: true; url: string } | { ok: false; why: "no_control" | "refused" | "no_page" | "sign_in" | "captcha" | "stopped"; message: string };

/**
 * Presses the cart's Checkout control and waits for the checkout page (up to
 * `timeoutMs`). Nothing is typed. A checkout that asks for a password or a
 * CAPTCHA first is left for the user.
 */
export async function goToCheckout(
  page: Pick<CouponPage, "snapshot" | "act">,
  from: Snapshot,
  opts: { timeoutMs?: number; pollMs?: number; stopped?: () => boolean } = {},
): Promise<CheckoutStep> {
  const target = checkoutTarget(from);
  if (!target) return { ok: false, why: "no_control", message: noBoxMessage(from) };
  // A press that navigates can lose its reply as the page unloads: the page itself says whether it worked.
  const pressed = await page.act({ type: "click", ref: target.ref }).catch(() => null);
  const poll = opts.pollMs ?? 500;
  const end = Date.now() + (opts.timeoutMs ?? 15_000);
  while (Date.now() < end) {
    await page.act({ type: "wait", ms: poll }).catch(() => null);
    if (opts.stopped?.()) return { ok: false, why: "stopped", message: "Stopped." };
    const snap = await page.snapshot().catch(() => null);
    // A new address with something on it: still loading pages show neither text nor controls.
    if (!snap || snap.url === from.url || (snap.text.trim().length < 80 && snap.elements.length < 3)) continue;
    if (detectCaptcha(snap)) return { ok: false, why: "captcha", message: "The checkout page asked for a CAPTCHA. Complete it yourself, then run Find coupons again." };
    if (snap.elements.some((e) => e.tag === "input" && e.type === "password")) {
      return { ok: false, why: "sign_in", message: "The checkout page asks you to sign in first. Sign in, then run Find coupons again on the checkout page." };
    }
    return { ok: true, url: snap.url };
  }
  if (pressed && !pressed.ok) return { ok: false, why: "refused", message: "The store's Checkout button did not respond. Open Checkout yourself and run Find coupons again." };
  return { ok: false, why: "no_page", message: "Checkout did not open. Open Checkout yourself and run Find coupons again." };
}

const EPS = 0.004;
// Why the page path stopped with a code still on the order: each says which
// step failed, so a live run's summary tells the two apart.
const REMOVE_FAILED_NOTE = "The store kept the earlier code on the order: I pressed its remove control, but the total did not go back, so I stopped testing there.";
const BOX_GONE_NOTE =
  "The store kept the earlier code on the order and shows no remove button I can use safely, and its coupon box is not available while that code is on, so I stopped testing there.";
const NO_APPLY_NOTE = "I typed a code into the coupon box, but no Apply button showed next to it, so I stopped testing there.";
const stackedNote = (kept: string, code: string): string =>
  "The store kept " + kept + " on the order and added " + code + " on top of it, so the total now counts both codes. Codes cannot be measured one at a time here, so I stopped testing.";

async function pageTester(
  page: CouponPage,
  times: SettleTimes,
  locate?: (snap: Snapshot) => Promise<FormHints | null>,
): Promise<CouponTester | TesterError> {
  const pause = async (ms: number): Promise<void> => void (await page.act({ type: "wait", ms }).catch(() => null));
  // A page that is reloading (a store whose Apply submits a form) does not answer for a moment.
  const look = async (): Promise<Snapshot | null> => {
    for (let i = 0; i < 4; i++) {
      const snap = await page.snapshot().catch(() => null);
      if (snap && typeof snap.text === "string" && Array.isArray(snap.elements)) return snap;
      await pause(POLL_MS);
    }
    return null;
  };
  // Never throws: a page that did not answer counts as a failed action.
  const act = async (a: Action): Promise<ActionResult> =>
    (await page.act(a).catch(() => null)) ?? { ok: false, action: a.type, message: "The page did not answer." };
  let hints: FormHints | undefined;
  const totalOf = (snap: Snapshot) => readTotal(snap.text, hints?.totalLabel);
  // The store's own discount line: part of the order, so never more than the order itself.
  const discountOf = (snap: Snapshot, code: string): number | null => {
    const d = readDiscount(snap.text, code, isRejectLine);
    return d !== null && d < baseline ? d : null;
  };

  // The box, after clicking what shows it when it is hidden ("Have a promo code?").
  const open = async (start: Snapshot): Promise<{ snap: Snapshot; form: NonNullable<ReturnType<typeof findForm>> } | null> => {
    let snap = start;
    const clicked = new Set<string>();
    for (let round = 0; round < 3; round++) {
      const form = findForm(snap, hints);
      if (form) return { snap, form };
      const target = revealTargets(snap, hints).find((e) => !clicked.has(e.role + ":" + e.name));
      if (!target) return null;
      clicked.add(target.role + ":" + target.name);
      if (!(await act({ type: "click", ref: target.ref })).ok) continue;
      for (let waited = 0; waited < Math.max(times.quietMs, POLL_MS); waited += POLL_MS) {
        await pause(POLL_MS);
        const next = await look();
        if (!next) return null;
        snap = next;
        if (findForm(snap, hints)) break;
      }
    }
    const form = findForm(snap, hints);
    return form ? { snap, form } : null;
  };

  let first = await look();
  if (!first) return { error: "error", message: "Could not read the page." };
  if (detectCaptcha(first)) return { error: "captcha", message: "Stopped: the page asks for a CAPTCHA. Complete it yourself." };
  let opened = await open(first);
  // Rules found no box or no total: ask the model which controls they are, once.
  const explicitBox = (form: NonNullable<ReturnType<typeof findForm>>): boolean =>
    STRONG_INPUT.test(form.input.name) && /^(?:apply|redeem)(?: (?:coupon|promo|discount|voucher))?(?: code)?$/i.test(form.apply?.name.trim() ?? "");
  if ((!opened || (!totalOf(opened.snap) && !explicitBox(opened.form))) && locate) {
    hints = (await locate(opened?.snap ?? first).catch(() => null)) ?? undefined;
    if (hints) {
      first = (await look()) ?? first;
      opened = await open(first);
    }
  }
  if (!opened) return { error: "no_form", message: noBoxMessage(first) };
  const base = totalOf(opened.snap);
  if (!base && !explicitBox(opened.form)) return { error: "error", message: "Could not read a total on this page, so savings cannot be measured." };
  // Funding dialogs can validate a code before displaying a price. Only
  // explicit rejections allow another try. Never compare against a preset.
  const baseline = base?.amount ?? 0;
  const inDialog = !!opened.snap.couponDialog;

  // A code that lowered the total and is still on the order.
  let kept: { code: string; total: number } | null = null;
  // Slowest time the store took to answer a code (message or new total), once seen.
  let answerMs: number | null = null;
  // A remove press that showed no effect in time may still land.
  let unsettled = false;
  // The final apply reloads the page at most once a run.
  let reloaded = false;

  // Clicks the control that removes `code` and waits for the total to go back.
  // A press that missed (a control redrawn under the pointer, a slow phone)
  // gets one more, on a fresh read of the page.
  const takeOff = async (snap: Snapshot, code: string): Promise<Snapshot | null | "none"> => {
    let from = snap;
    for (let press = 0; press < 2; press++) {
      // The second press only while the code is still listed: with its line gone,
      // the nearest remove control could be another coupon's (the shopper's own).
      if (press === 1 && !showsCode(from.text, code)) return null;
      const target = removeTarget(from, code);
      if (!target) return press === 0 ? "none" : null;
      if (!(await act({ type: "click", ref: target.ref })).ok) return null;
      for (let waited = 0; waited < Math.max(times.maxMs, POLL_MS); waited += POLL_MS) {
        await pause(POLL_MS);
        const next = await look();
        if (!next) return null;
        from = next;
        const t = totalOf(next)?.amount;
        if (t !== undefined && Math.abs(t - baseline) <= EPS) return next;
      }
    }
    return null;
  };

  const tryCode = async (code: string): Promise<TryResult> => {
    let before = await look();
    if (!before) return { total: null, accepted: null, note: "Could not read the page." };
    if (detectCaptcha(before)) return { total: null, accepted: null, captcha: true };
    // Measure codes one at a time: take the last working code off first. A
    // store with no remove control keeps it on; the read after Apply then
    // tells whether this code replaced it (see below).
    if (kept) {
      const off = await takeOff(before, kept.code);
      if (off === null) {
        unsettled = true;
        return { total: null, accepted: null, halt: true, note: REMOVE_FAILED_NOTE };
      }
      if (off !== "none") {
        before = off;
        kept = null;
      }
    }
    if (inDialog && !before.couponDialog) return { total: null, accepted: null, halt: true, note: "The coupon dialog closed." };
    const box = await open(before);
    if (!base && (!box || !explicitBox(box.form))) return { total: null, accepted: null, halt: true, note: "The coupon controls changed." };
    if (!box) return { total: null, accepted: null, ...(kept ? { halt: true, note: BOX_GONE_NOTE } : { note: "The coupon box is gone." }) };
    const typed = await act({ type: "type", ref: box.form.input.ref, text: code, clear: true });
    if (!typed.ok) return { total: null, accepted: null, note: "Could not type the code: " + typed.message };
    // Some stores enable Apply only once a code is typed.
    const ready = await look();
    const now = ready ? findForm(ready, hints) : null;
    // A box whose Apply never showed: no code can be tried here, so stop rather than type the rest.
    if (ready && now && !now.apply) return { total: null, accepted: null, halt: true, note: NO_APPLY_NOTE };
    if (!ready || !now?.apply || now.apply.disabled) return { total: null, accepted: null, note: "The Apply button stayed disabled." };
    if ((inDialog && !ready.couponDialog) || (!base && !explicitBox(now))) return { total: null, accepted: null, halt: true, note: "The coupon controls changed." };
    const preTotal = totalOf(ready)?.amount ?? baseline;
    const clicked = await act({ type: "click", ref: now.apply.ref });
    if (!clicked.ok) return { total: null, accepted: null, note: "Could not press Apply: " + clicked.message };

    // Wait for the store's answer: a message, or a total that changed and held.
    // Once the store has answered a code, quiet codes wait about twice its answer time.
    const quiet = answerMs === null ? times.quietMs : Math.min(times.quietMs, Math.max(MIN_QUIET_MS, 2 * answerMs + POLL_MS));
    let after = ready;
    let reply: StoreReply = null;
    let message: string | null = null;
    let changed: number | null = null;
    let waited = 0;
    let answeredAt: number | null = null;
    for (let i = 0; ; i++) {
      const limit = reply === "busy" || reply === "accepted" ? Math.max(times.maxMs, quiet) : quiet;
      if (i > 0 && waited >= limit) break;
      const step = Math.min(POLL_MS, Math.max(limit - waited, 0));
      await pause(step);
      waited += step;
      const next = await look();
      if (!next) return { total: null, accepted: null, note: "Could not read the page after applying." };
      if (detectCaptcha(next)) return { total: null, accepted: null, captcha: true };
      after = next;
      const fresh = newLines(ready.text, next.text);
      if (inDialog && !next.couponDialog) return { total: null, accepted: null, halt: true, note: "The dialog closed before I could confirm the code." };
      if (!base) {
        for (const line of fresh.split("\n")) {
          if (!/coupon|promo|discount|voucher|\bcode\b/i.test(line) && !showsCode(line, code)) continue;
          if (isRejectLine(line) || /already (?:used|redeemed)|not accepted/i.test(line)) {
            return { total: null, accepted: false, message: storeMessage(line, () => true) ?? "Code rejected." };
          }
          if (/\b(?:applied|redeemed|accepted|activated)\b/i.test(line) && !/\b(?:not|never|failed|unsuccessful|cannot|could|will|can|once|already)\b/i.test(line)) {
            return { total: null, accepted: true, note: "The site accepted the code." };
          }
        }
        continue;
      }
      reply = storeReply(fresh) ?? reply;
      message ??= storeMessage(fresh, isRejectLine);
      const t = totalOf(next)?.amount ?? null;
      const moved = t !== null && Math.abs(t - preTotal) > EPS;
      if (answeredAt === null && (moved || (reply !== null && reply !== "busy"))) answeredAt = waited;
      if (moved) {
        if (changed !== null && Math.abs(t - changed) <= EPS) break;
        changed = t;
        continue;
      }
      changed = null;
      if (reply === "rejected") break;
    }
    if (!base) return { total: null, accepted: null, note: "The site did not clearly confirm or reject the code." };
    if (answeredAt !== null) answerMs = Math.max(answerMs ?? 0, answeredAt);
    const total = totalOf(after)?.amount ?? null;
    if (total === null) return { total: null, accepted: null, note: "Total not readable after applying." };
    // The earlier code could not be taken off first (no remove control). Its
    // line gone from the page, with a different total or a sign this one was
    // taken, means the store swapped it for this code: this total is this
    // code's alone. Still listed with a lower total, the store stacked them,
    // and no single code can be measured here. Otherwise the store kept the
    // earlier code and did not take this one in its place.
    if (kept && kept.code !== code) {
      const keptOn = showsCode(after.text, kept.code);
      const same = Math.abs(total - kept.total) <= EPS;
      const back = Math.abs(total - baseline) <= EPS;
      const swapped = !keptOn && (back || (reply !== "rejected" && (!same || reply === "accepted" || showsCode(after.text, code))));
      if (!swapped) {
        if (keptOn && total < kept.total - EPS) return { total: null, accepted: null, halt: true, note: stackedNote(kept.code, code) };
        return { total: null, accepted: reply === "rejected" ? false : null, note: "The store kept " + kept.code + " on the order and did not take this code in its place." };
      }
    }
    const lowered = total < baseline - EPS;
    kept = lowered ? { code, total } : null;
    if (reply === "rejected" && !lowered) return { total, accepted: false, note: "Not accepted by the store.", ...(message ? { message } : {}) };
    const discount = lowered ? discountOf(after, code) : null;
    return { total, accepted: reply === "accepted" ? true : null, ...(discount !== null ? { discount } : {}) };
  };

  // Puts the winner on at the end of a run, whatever state testing left the
  // order in (owner 2026-11-22, CARRY the FIRE: "it should always apply the
  // coupon at the end"). Unlike `tryCode`, which stops rather than measure a
  // code wrongly, nothing here gives up early: an earlier code that would not
  // come off is pressed off again, and the winner is typed over whatever is
  // left; if the total is still not the winner's, the page is reloaded (the
  // store's own state, and fresh controls) and all of it is done once more.
  // `quick` (the user pressed Stop): no reload.
  const putOn = async (code: string, want?: number, quick?: boolean): Promise<number | null> => {
    const wanted = (t: number): boolean => t < baseline - EPS && (want === undefined || t <= want + 0.005);
    // The winner's line on the order; the store's "WIN20 can't be used" is not one.
    const lists = (text: string): boolean => showsCode(text.split("\n").filter((l) => !isRejectLine(l)).join("\n"), code);
    // The winner's total, when the order shows it: its own line, or it was the last code that took.
    const onOrder = (snap: Snapshot): number | null => {
      const t = totalOf(snap)?.amount;
      return t !== undefined && wanted(t) && (kept?.code === code || lists(snap.text)) ? t : null;
    };
    // Let a late remove land first, so the winner is not read as on and then taken off.
    if (unsettled) {
      unsettled = false;
      for (let waited = 0; waited < Math.max(times.maxMs, POLL_MS); waited += POLL_MS) {
        await pause(POLL_MS);
        const snap = await look();
        const t = snap ? totalOf(snap)?.amount : undefined;
        if (t !== undefined && Math.abs(t - baseline) <= EPS) {
          kept = null;
          break;
        }
      }
    }
    // Set when a reload cannot help: the winner is listed, at a total that is not the one tested.
    let listed = false;
    for (let round = 0; round < 2; round++) {
      if (round === 1) {
        if (quick || listed || reloaded || !page.cart?.reload) break;
        reloaded = true;
        await page.cart.reload().catch(() => undefined);
        await pause(Math.max(times.quietMs, 1000));
      }
      let snap = await look();
      if (!snap) continue;
      if (detectCaptcha(snap)) return null;
      const now = onOrder(snap);
      if (now !== null) {
        kept = { code, total: now };
        return now;
      }
      const t0 = totalOf(snap)?.amount;
      // Listed on the order at some other total (the cart changed): typing it again could take it off.
      if (t0 !== undefined && t0 < baseline - EPS && lists(snap.text)) {
        listed = true;
        continue;
      }
      // An earlier code still on: press it off, and go on either way. Most stores swap it for the code typed next.
      // Only while its line shows, so the press never lands on another coupon's remove control.
      const other = kept && kept.code !== code ? kept.code : null;
      const target = other && showsCode(snap.text, other) ? removeTarget(snap, other) : null;
      if (other && target && (await act({ type: "click", ref: target.ref })).ok) {
        for (let waited = 0; waited < Math.max(times.maxMs, POLL_MS); waited += POLL_MS) {
          await pause(POLL_MS);
          const next = await look();
          if (!next) break;
          snap = next;
          const t = totalOf(next)?.amount;
          if ((t !== undefined && Math.abs(t - baseline) <= EPS) || !showsCode(next.text, other)) {
            kept = null;
            break;
          }
        }
      }
      const box = await open(snap);
      if (!box) continue;
      if (!(await act({ type: "type", ref: box.form.input.ref, text: code, clear: true })).ok) continue;
      const ready = await look();
      const form = ready ? findForm(ready, hints) : null;
      if (!ready || !form?.apply || form.apply.disabled) continue;
      if (!(await act({ type: "click", ref: form.apply.ref })).ok) continue;
      // The winner's total, read twice running; a store that says no ends the wait.
      let seen: number | null = null;
      for (let waited = 0; waited < Math.max(times.maxMs, POLL_MS); waited += POLL_MS) {
        await pause(POLL_MS);
        const next = await look();
        if (!next) break;
        if (detectCaptcha(next)) return null;
        const t = totalOf(next)?.amount;
        // The winner's own line, or its tested total with the earlier code's line gone: never the earlier code's total alone.
        const mine = lists(next.text) || (want !== undefined && t !== undefined && Math.abs(t - want) <= 0.005 && !(other && showsCode(next.text, other)));
        if (t !== undefined && wanted(t) && mine) {
          if (seen !== null && Math.abs(seen - t) <= EPS) {
            kept = { code, total: t };
            return t;
          }
          seen = t;
          continue;
        }
        seen = null;
        if (storeReply(newLines(ready.text, next.text)) === "rejected") break;
      }
    }
    return null;
  };

  return {
    method: "page",
    baseline: base?.amount ?? null,
    ...(base?.currency ? { currency: base.currency } : {}),
    tryCode,
    apply: putOn,
    async discount(code) {
      const snap = await look();
      return snap ? discountOf(snap, code) : null;
    },
    async finish(winner) {
      // The page path cannot take a rejected code's text out of the box
      // reliably on every store; it clears the box when nothing won so the
      // user is not left with a failed code typed in.
      if (base && winner === null && !kept) {
        const snap = await look();
        const input = snap && !!snap.couponDialog === inDialog && findForm(snap, hints)?.input;
        if (input) await act({ type: "type", ref: input.ref, text: "", clear: true });
      }
    },
  };
}

export interface TesterOptions {
  /** Page path: how long a code that changed nothing gets before it counts as no saving (default 2500 ms). */
  settleMs?: number;
  /** Page path: longest wait while the store says it is applying the code (default 8000 ms). */
  maxSettleMs?: number;
  /** Page path: asks the model which controls are the coupon box, Apply, and the total, when the rules find none. */
  locate?: (snap: Snapshot) => Promise<FormHints | null>;
}

/**
 * Opens a way to test codes on this page: the store's cart API when it has
 * one, else its coupon box. Reads the baseline total. Done before the web
 * search, so a page with no coupon box fails fast.
 */
export async function openCouponTester(page: CouponPage, opts: TesterOptions = {}): Promise<CouponTester | TesterError> {
  const viaCart = page.cart ? await cartTester(page.cart, page).catch(() => null) : null;
  if (viaCart && !("error" in viaCart)) return viaCart;
  const quietMs = opts.settleMs ?? 2500;
  const viaPage = await pageTester(page, { quietMs, maxMs: Math.max(opts.maxSettleMs ?? 8000, quietMs) }, opts.locate);
  // A cart API that answers an empty cart on a page that shows an order (a
  // headless storefront's checkout, whose cart lives elsewhere) is not the
  // last word: the page's own coupon box and total still count. Only when
  // the page has neither does the empty cart explain the stop.
  if (viaCart && "error" in viaCart && "error" in viaPage && viaPage.error === "no_form") return viaCart;
  return viaPage;
}

export interface BatchState {
  noTotal?: boolean;
  /** Codes tested so far; none of them lowered the total (a checkpoint: maybe some did). */
  tried: number;
  /** Asked part way through a round, not after it (owner 2026-10-27): false ends testing and applies the best so far. */
  checkpoint?: { seconds: number; best?: string };
}

/** A checkpoint comes after this many codes, or this long, while codes remain (owner 2026-10-27: "25 or 30 coupons", "1 minute, 30 seconds"). */
export const CHECK_CODES = 30;
export const CHECK_MS = 90_000;

/** Codes found while a search is still running, handed to the tester as they come. */
export class CodeQueue implements AsyncIterable<CouponCandidate[]> {
  private items: CouponCandidate[][] = [];
  private waiting: ((r: IteratorResult<CouponCandidate[]>) => void) | null = null;
  private closed = false;

  push(list: CouponCandidate[]): void {
    if (this.closed || list.length === 0) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: list, done: false });
    } else this.items.push(list);
  }

  /** Every list already pushed and not yet taken, as one list. */
  takeReady(): CouponCandidate[] {
    return this.items.splice(0).flat();
  }

  /** No more codes will come (the search ended or was stopped). */
  close(): void {
    this.closed = true;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<CouponCandidate[]> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

export interface CouponInput extends TesterOptions {
  page: CouponPage;
  /** An already opened tester (see `openCouponTester`); otherwise one is opened from `page`. */
  tester?: CouponTester;
  codes: CouponCandidate[];
  /** More codes from the search still running; each is tested as it arrives, and the first round ends when this does. */
  incoming?: AsyncIterable<CouponCandidate[]>;
  control?: AgentControl;
  signal?: AbortSignal;
  /** Pause between codes, to be gentle with the store. */
  delayMs?: number;
  /**
   * Asked after a round (every code one search found) in which no code saved
   * money, when more can be found; false stops. Absent: no further search.
   */
  askMore?: (s: BatchState) => Promise<boolean>;
  /** Asked every CHECK_CODES codes or CHECK_MS while codes remain; false ends testing and applies the best so far. */
  checkpoint?: (s: BatchState) => Promise<boolean>;
  /** Clock for the checkpoint (tests). */
  now?: () => number;
  /** Finds codes not in `known` (a new web search). Used only after askMore says yes; a stream is tested as it arrives. */
  findMore?: (known: string[]) => Promise<CouponCandidate[]> | AsyncIterable<CouponCandidate[]>;
  /** Puts the codes still waiting in testing order, before each try (src/coupons/priority.ts). */
  rank?: (pending: CouponCandidate[], attempts: CouponAttempt[]) => CouponCandidate[];
  /** Wait before the second try at re-applying the winner (default 1500 ms). */
  reapplyRetryMs?: number;
  /** Called just before each code is tried. */
  onTry?: (code: string) => void;
  /** `currency` as the store prints it, for showing amounts. */
  onAttempt?: (a: CouponAttempt, index: number, total: number, currency?: string) => void;
}

const attemptOf = (cand: CouponCandidate, r: { total: number | null; accepted: boolean | null; message?: string; discount?: number }, saving: number | null, note: string): CouponAttempt => ({
  code: cand.code,
  origin: cand.origin,
  ...(cand.sourceUrl ? { sourceUrl: cand.sourceUrl } : {}),
  ...(cand.context ? { context: cand.context } : {}),
  ...(cand.conditions ? { conditions: cand.conditions } : {}),
  total: r.total,
  saving,
  ...(r.discount !== undefined && saving !== null && saving > 0 ? { discount: r.discount } : {}),
  accepted: r.accepted,
  note,
  ...(r.message ? { message: r.message, kind: rejectKind(r.message) } : {}),
});

export async function runCouponSearch(input: CouponInput): Promise<CouponOutcome> {
  const { control, signal } = input;
  const attempts: CouponAttempt[] = [];
  const halted = (): boolean => control?.isStopped === true || signal?.aborted === true;

  const codes: CouponCandidate[] = [];
  const add = (list: CouponCandidate[]): void => {
    for (const c of list) {
      if (codes.length >= MAX_TOTAL) return;
      const code = c.code.trim().toUpperCase();
      if (!CODE_RE.test(code) || codes.some((x) => x.code === code)) continue;
      codes.push({ ...c, code });
    }
  };
  add(input.codes);

  const tester = input.tester ?? (await openCouponTester(input.page, input));
  if ("error" in tester) {
    return { status: tester.error, method: null, baseline: null, attempts, applied: false, untested: codes.length, message: tester.message };
  }
  const baseline = tester.baseline;
  let haltNote = "";
  const result = (status: CouponStatus, message: string, extra: Partial<CouponOutcome> = {}): CouponOutcome => {
    const best = bestOf(attempts);
    return {
      status,
      method: tester.method,
      baseline,
      ...(tester.currency ? { currency: tester.currency } : {}),
      ...(haltNote ? { note: haltNote } : {}),
      attempts,
      ...(best ? { best } : {}),
      applied: false,
      untested: Math.max(codes.length - attempts.filter((a) => !a.combo).length, 0),
      message,
      ...extra,
    };
  };
  if (codes.length === 0 && !input.incoming) {
    await tester.finish(null).catch(() => undefined);
    return result("no_codes", "No codes to try.");
  }
  const savingOf = (total: number | null): number | null => (total === null || baseline === null ? null : Math.round((baseline - total) * 100) / 100);
  const noteOf = (r: TryResult, saving: number | null): string =>
    (r.message ? "The store said: “" + r.message + "”" : undefined) ??
    r.note ??
    (r.accepted === false
      ? "Not accepted by the store."
      : saving !== null && saving > 0
        ? "Saves " + formatMoney(saving, tester.currency) + "."
        : r.accepted
          ? "Accepted, but no lower total."
          : "No saving.");

  let stoppedEarly: CouponStatus | null = null;
  let exhausted = false;
  let i = 0;
  // One round per search: the codes it found, tested as they arrive (owner,
  // 2026-10-17: test as many as the search found, not a fixed batch).
  let feed: AsyncIterator<CouponCandidate[]> | undefined = input.incoming?.[Symbol.asyncIterator]();
  // Codes already waiting in a CodeQueue join before the next pick, so the ranking sees all of them.
  let source: AsyncIterable<CouponCandidate[]> | undefined = input.incoming;
  const ready = (): void => {
    if (feed && source instanceof CodeQueue) add(source.takeReady());
  };
  /** How many codes were known when the latest extra search started. */
  let searchedFrom: number | null = null;
  const now = input.now ?? Date.now;
  const started = now();
  let checkedAt = 0;
  let checkedTime = started;
  outer: for (;;) {
    for (;;) {
      if (i >= codes.length) {
        if (!feed) break;
        const waitingSince = now();
        const next = await feed.next();
        checkedTime += now() - waitingSince;
        if (next.done) {
          feed = undefined;
          break;
        }
        add(next.value);
        continue;
      }
      ready();
      if (input.rank && codes.length - i > 1) codes.splice(i, codes.length - i, ...input.rank(codes.slice(i), attempts));
      const cand = codes[i]!;
      if (halted()) {
        stoppedEarly = "stopped";
        break outer;
      }
      // The checkpoint only makes sense after at least one try.
      if (input.checkpoint && i > checkedAt && (i - checkedAt >= CHECK_CODES || now() - checkedTime >= CHECK_MS)) {
        const lead = bestOf(attempts);
        const best =
          lead && baseline !== null && lead.total !== null
            ? (lead.combo ? lead.combo.join(" + ") : lead.code) + ", " + percentOff(baseline, lead.total) + " (saves " + formatMoney(lead.saving ?? 0, tester.currency) + ")"
            : undefined;
        const keep = await input.checkpoint({ tried: i, ...(baseline === null ? { noTotal: true } : {}), checkpoint: { seconds: Math.round((now() - started) / 1000), ...(best ? { best } : {}) } });
        if (halted()) {
          stoppedEarly = "stopped";
          break outer;
        }
        if (!keep) break outer;
        checkedAt = i;
        checkedTime = now();
      }
      i++;
      input.onTry?.(cand.code);
      const r = await tester.tryCode(cand.code);
      if (r.captcha) {
        // Recorded so the user sees which code was being tried; then a hard stop.
        const attempt = attemptOf(cand, { total: null, accepted: null }, null, "The page asked for a CAPTCHA.");
        attempts.push(attempt);
        input.onAttempt?.(attempt, attempts.length, codes.length, tester.currency);
        stoppedEarly = "captcha";
        break outer;
      }
      if (r.rateLimited) {
        stoppedEarly = "rate_limited";
        break outer;
      }
      if (r.halt) {
        haltNote = r.note ?? "";
        break outer;
      }
      const measured = savingOf(r.total);
      // A cent or two off is not a coupon worth applying (live run 2026-10-19:
      // WELCOME10 took $0.01 off $177.10 and was then tried with the real winner).
      const tiny = baseline !== null && measured !== null && measured > 0 && measured < tinySaving(baseline);
      const saving = tiny ? 0 : measured;
      const attempt = attemptOf(cand, r, saving, tiny ? "Takes off only " + formatMoney(measured, tester.currency) + ", too little to count." : noteOf(r, saving));
      attempts.push(attempt);
      input.onAttempt?.(attempt, attempts.length, codes.length, tester.currency);
      if (baseline === null && r.accepted !== false) {
        haltNote = r.accepted ? "The site accepted **" + cand.code + "**. I left it applied." : "I couldn't confirm **" + cand.code + "**, so I stopped to avoid replacing a possible discount.";
        break outer;
      }
      if (input.delayMs) await new Promise((res) => setTimeout(res, input.delayMs));
    }
    if (halted()) {
      stoppedEarly = "stopped";
      break;
    }
    // A search after the first that added nothing new: nothing left to find.
    if (searchedFrom !== null && codes.length === searchedFrom) {
      exhausted = true;
      break;
    }
    // Once a code saves money no further search is offered: the "search
    // again" question is for runs where nothing has worked yet.
    if (bestOf(attempts) || !input.askMore || !input.findMore || codes.length >= MAX_TOTAL || codes.length === 0) break;
    const more = await input.askMore({ tried: i, ...(baseline === null ? { noTotal: true } : {}) });
    if (!more || halted()) break;
    searchedFrom = codes.length;
    const found = input.findMore(codes.map((c) => c.code));
    if (Symbol.asyncIterator in found) {
      source = found;
      feed = found[Symbol.asyncIterator]();
    }
    else add(await found.catch(() => []));
  }
  if (feed) await feed.return?.();
  // Nothing found to test (a stop during the search included): the caller says why.
  if (attempts.length === 0 && codes.length === 0) {
    await tester.finish(null).catch(() => undefined);
    return result("no_codes", "No codes to try.");
  }

  // Stores whose cart API allows stacking: the best code with each of the next
  // best, kept only when the store takes both and the total drops further.
  if (!stoppedEarly && !haltNote && baseline !== null && tester.tryCombo) {
    const winners = attempts.filter((a) => !a.combo && a.accepted !== false && a.saving !== null && a.saving > 0).sort((a, b) => (b.saving ?? 0) - (a.saving ?? 0));
    const top = winners[0];
    if (top) {
      for (const other of winners.slice(1, 1 + MAX_COMBOS)) {
        if (halted()) break;
        const combo = [top.code, other.code];
        const r = await tester.tryCombo(combo).catch((): TryResult => ({ total: null, accepted: null, note: "The store did not answer." }));
        if (r.rateLimited || r.captcha) break;
        const beats = r.accepted === true && r.total !== null && r.total < (top.total ?? baseline) - EPS;
        const saving = savingOf(r.total);
        const attempt: CouponAttempt = {
          code: combo.join(","),
          combo,
          origin: top.origin,
          total: r.total,
          saving,
          accepted: r.accepted === true ? (beats ? true : false) : r.accepted,
          note: beats ? "Together: saves " + formatMoney(saving ?? 0, tester.currency) + "." : r.accepted === true ? "Both accepted, but no lower total." : "The store does not combine these codes.",
        };
        attempts.push(attempt);
        input.onAttempt?.(attempt, attempts.length, codes.length, tester.currency);
      }
    }
  }

  const best = bestOf(attempts);
  if (stoppedEarly === "captcha") {
    return result("captcha", "Stopped: the page asks for a CAPTCHA. Complete it yourself.");
  }
  if (baseline === null) return result(stoppedEarly ?? "done", haltNote || "No code was confirmed.");
  if (!best || best.total === null) {
    await tester.finish(null).catch(() => undefined);
    const message =
      stoppedEarly === "rate_limited"
        ? "The store asked to slow down."
        : exhausted
          ? "No code lowered the total, and no more codes were found."
          : "No code lowered the total.";
    return result(stoppedEarly ?? "done", message, exhausted ? { exhausted } : {});
  }
  // Savings are measured against the starting cart: if the shopper changed it meanwhile, no comparison holds (QA 2026-10-29).
  if (tester.unchanged && !(await tester.unchanged().catch(() => true))) {
    await tester.finish(null).catch(() => undefined);
    return result("error", "Your cart changed while I was testing codes, so I can't tell which code saves the most. Your own codes are back as they were. Try Find coupons again.");
  }
  // Apply the winner (later attempts replaced it) and confirm with a fresh read.
  // A slow checkout can miss the first try (owner's sproos log 2026-10-29:
  // "I couldn't re-apply it"); one more after a short wait, which on the page
  // path first reads whether the code is already on the order.
  const winnerTotal = best.total;
  const reapply = async (): Promise<boolean> => {
    const total = await tester.apply(best.code, winnerTotal, halted()).catch(() => null);
    return total !== null && total <= winnerTotal + 0.005;
  };
  let reapplied: CouponOutcome["reapplied"] = "first";
  let applied = await reapply();
  if (!applied && !halted()) {
    await new Promise((res) => setTimeout(res, input.reapplyRetryMs ?? 1500));
    applied = await reapply();
    reapplied = applied ? "retry" : "failed";
  } else if (!applied) reapplied = "failed";
  // The discount line as the order shows it now, with the winner on.
  if (applied && !best.combo && tester.discount) {
    const line = await tester.discount(best.code).catch(() => null);
    if (line !== null) best.discount = line;
  }
  await tester.finish(applied ? best.code : null).catch(() => undefined);
  const shown = best.combo ? best.combo.join(" + ") : best.code;
  return result(stoppedEarly ?? "done", applied ? "Best code " + shown + " applied." : "Best code " + shown + " could not be re-applied.", { applied, reapplied });
}

/** "45 seconds", "1 minute", "1 min 30 s": how long a run has gone, for the checkpoint question. */
export const duration = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + " second" + (s === 1 ? "" : "s");
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? m + " min " + rest + " s" : m + " minute" + (m === 1 ? "" : "s");
};

/**
 * The store's own discount for an attempt, when the total fell by less than
 * it: the store added another charge (shipping, tax) along with the code
 * (owner 2026-11-22: "I save $34.79 which is 20% not 14%"). Else null: a
 * line smaller than the drop, or far from it, is more likely misread than real.
 */
export const lineDiscount = (a: CouponAttempt, baseline: number): number | null => {
  if (a.discount === undefined || a.total === null) return null;
  const gap = a.discount - (baseline - a.total);
  return gap >= 0.05 && gap <= Math.max(25, baseline * 0.25) ? a.discount : null;
};

/** "20% off" for the drop from `baseline` to `total`. */
export const percentOff = (baseline: number, total: number): string => {
  const p = baseline > 0 ? ((baseline - total) / baseline) * 100 : 0;
  return p >= 1 ? Math.round(p) + "% off" : "under 1% off";
};

/** What the web search found, for the summary's first line. */
export interface DiscoveryInfo {
  brand: string;
  searched: boolean;
  error?: { code: string; message: string };
  /** Codes from the store's own site. */
  store: number;
  verified: number;
  reported: number;
  masked: number;
  dropped: number;
  offers?: string[];
  /** Pages opened in a background Safari tab because the web reader could not load them, and codes found there. */
  browserOpened?: number;
  browserCodes?: number;
  /** Scout pressed the cart's Checkout button itself because the coupon box is only there. */
  atCheckout?: boolean;
  /** Pages that needed the browser and were not opened: Scout has no access to those sites in Safari. */
  browserDeclined?: number;
  /** Guessed codes added after the search (owner decision 2026-10-19). */
  guesses?: number;
}

export const plural = (n: number, what: string): string => n + " " + what + (n === 1 ? "" : "s");

/** How the codes were found, in plain words. Built in code, not by the model. */
export function discoveryLine(d: DiscoveryInfo): string {
  const found = d.store + d.verified + d.reported;
  const parts: string[] = [];
  if (d.store) parts.push(plural(d.store, "code") + " on the store's own site");
  if (d.verified) parts.push(plural(d.verified, "code") + " read on the pages that post them");
  if (d.reported) parts.push(plural(d.reported, "code") + " the search reported from pages it returned");
  const list = parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : (parts[0] ?? "");
  let line = "";
  if (!d.searched) line = "I did not search the web.";
  else if (d.error) line = "The web search ended early (" + d.error.message.replace(/\.$/, "") + ").";
  else line = "I searched the web for " + d.brand + " codes.";
  line += found ? " Found " + (parts.length > 1 ? plural(found, "code") + ": " + list : list) + "." : " No code posted for " + d.brand + " could be found.";
  if (d.masked) line += " " + plural(d.masked, "code") + " shown masked or behind a button could not be read, so " + (d.masked === 1 ? "it was" : "they were") + " not tested.";
  if (d.dropped) line += " " + plural(d.dropped, "code") + " the search mentioned without a page it had opened " + (d.dropped === 1 ? "was" : "were") + " left out.";
  if (d.browserOpened) {
    line +=
      " The web reader couldn't load " + plural(d.browserOpened, "page") + ", so I opened " + (d.browserOpened === 1 ? "it" : "them") + " in " + browserName() + " and found " +
      (d.browserCodes ? plural(d.browserCodes, "code") + " there (found on the page, not yet tested)." : "no code there.");
  }
  if (d.guesses) line += " Then " + plural(d.guesses, "guessed code") + " built from the store's name and common codes.";
  if (d.browserDeclined) {
    line +=
      " " + plural(d.browserDeclined, "page") + " the web reader couldn't load " + (d.browserDeclined === 1 ? "was" : "were") +
      " not opened in " + browserName() + ", because Scout isn't allowed on " + (d.browserDeclined === 1 ? "that site" : "those sites") + " (" + browserName() + " extension settings).";
  }
  return line;
}

/** "What the store said: Expired: A, B. Only on certain days or times: C." Built from each code's reply group. */
export function storeSaid(attempts: CouponAttempt[]): string {
  const groups = groupByKind(attempts.filter((a) => !a.combo && a.accepted === false));
  if (!groups.length || groups.every((g) => g.kind === "invalid" || g.kind === "other")) return "";
  const shown = (codes: string[]): string => (codes.length > 6 ? codes.slice(0, 6).join(", ") + " and " + (codes.length - 6) + " more" : codes.join(", "));
  return "What the store said: " + groups.map((g) => KIND_LABEL[g.kind] + ": " + shown(g.codes)).join(". ") + ".";
}

/** "Codes found online came from wethrift.com (12), simplycodes.com (3)." The sites behind the tested codes, most first. */
export function whereFrom(attempts: CouponAttempt[]): string {
  const counts = new Map<string, number>();
  for (const a of attempts) {
    if (a.combo || a.origin === "guess" || a.origin === "remembered") continue;
    const host = a.sourceUrl ? bareHost(a.sourceUrl) : "";
    if (host) counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  const sites = [...counts].sort((x, y) => y[1] - x[1]);
  const parts = sites.slice(0, 6).map(([h, n]) => h + " (" + n + ")");
  if (sites.length > 6) parts.push(plural(sites.length - 6, "other site"));
  if (!sites.length) return "";
  return "Codes found online came from " + parts.join(", ") + ".";
}

const NOTHING_DONE = "Nothing was bought, and none of your details were filled in.";
const CHECKOUT_WHY: Record<NonNullable<CheckoutCheck["why"]>, string> = {
  sign_in: "the checkout page asks you to sign in first",
  captcha: "the checkout page asked for a CAPTCHA",
  no_page: "checkout didn't open",
  blocked: "Scout isn't allowed on the checkout's site",
  stopped: "you pressed Stop",
  unreadable: "I couldn't read the checkout page",
};

/** "**WIN20** (the store said: “Already used.”) and **NEXT10**": codes the checkout did not take. */
const notTaken = (list: CheckoutCheck["refused"]): string => {
  const names = list.map((r) => "**" + r.code + "**" + (r.message ? " (the store said: “" + r.message + "”)" : ""));
  return names.length <= 1 ? (names[0] ?? "") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
};

/**
 * What checkout showed for the cart's winner (coupon plan step 9), in place of
 * "It's applied to your cart". "Confirmed" only when the checkout's own
 * discount line for the code was read.
 */
function checkoutLine(c: CheckoutCheck, best: CouponAttempt, baseline: number, money: (v: number) => string): string {
  switch (c.result) {
    case "confirmed": {
      const tested = lineDiscount(best, baseline) ?? best.saving ?? 0;
      const differs = c.saving !== undefined && Math.abs(c.saving - tested) > Math.max(0.5, tested * 0.1);
      return "I checked it at checkout and it's still applied." + (differs ? " The checkout shows **" + money(c.saving ?? 0) + "** off with it." : "") + " " + NOTHING_DONE;
    }
    case "reapplied":
      return "At checkout it wasn't on the order, so I entered it in the checkout's coupon box and it's applied there now. " + NOTHING_DONE;
    case "replaced": {
      const base = c.baseline;
      const off = c.saving !== undefined ? ": it takes off **" + money(c.saving) + "**" + (base ? " (" + percentOff(base, base - c.saving) + ")" : "") : "";
      return "At checkout the store didn't take " + notTaken(c.refused) + ", so I applied **" + c.code + "** there instead" + off + ". " + NOTHING_DONE;
    }
    case "refused":
      return "It worked in your cart, but at checkout the store didn't take " + notTaken(c.refused) + ", so no code is applied there. " + NOTHING_DONE;
    case "missing":
      return "It's applied to your cart, but at checkout it wasn't on the order and I couldn't apply it there, so enter **" + best.code + "** in the checkout's coupon box before you pay. " + NOTHING_DONE;
    case "unclear":
      return "It's applied to your cart. At checkout I saw **" + best.code + "** listed but couldn't read its discount there, so check it before you pay. " + NOTHING_DONE;
    case "not_checked":
      if (c.why === "stopped" && c.refused.length)
        return "You pressed Stop while I was checking it at checkout, after the store didn't take " + notTaken(c.refused) + " there, so no code is confirmed at checkout. " + NOTHING_DONE;
      return "It's applied to your cart, but I didn't check it at checkout: " + CHECKOUT_WHY[c.why ?? "no_page"] + ". " + NOTHING_DONE;
  }
}

/**
 * Chat summary of a run: one to four sentences on what was done and what came
 * of it (owner, 2026-10-17). Each code's result stays in the Working card.
 * Built in code, not by the model.
 */
export function couponSummary(o: CouponOutcome, discovery?: DiscoveryInfo): string {
  const money = (v: number): string => formatMoney(v, o.currency);
  const n = o.attempts.filter((a) => !a.combo).length;
  const tested = "**" + plural(n, "code") + "**";
  if (o.status === "no_form" || o.status === "error" || o.status === "no_codes" || o.status === "search_failed" || (o.status === "stopped" && n === 0)) {
    const head = discovery ? discoveryLine(discovery) : "";
    return (head ? head + " " : "") + o.message;
  }
  // Guessed and remembered codes are named apart from the ones found online.
  const singles = o.attempts.filter((a) => !a.combo);
  const guessed = singles.filter((a) => a.origin === "guess").length;
  const recalled = singles.filter((a) => a.origin === "remembered").length;
  const online = n - guessed - recalled;
  const extra = [recalled ? recalled + " that worked here before" : "", guessed ? guessed + (guessed === 1 ? " guess" : " guesses") : ""].filter(Boolean);
  const found =
    extra.length === 0
      ? discovery?.searched ? " found online for " + discovery.brand : ""
      : " (" + [online ? online + (discovery?.searched ? " found online for " + discovery.brand : " found online") : "", ...extra].filter(Boolean).join(" and ") + ")";
  const out: string[] = [];
  if (o.status === "captcha") out.push("I stopped after " + tested + " because the page asked for a CAPTCHA. Complete it yourself, then try again.");
  else if (o.status === "rate_limited") out.push("I stopped after " + tested + " because the store asked to slow down. Try again in a few minutes.");
  if (o.best && o.best.total !== null && o.baseline !== null) {
    const shown = o.best.combo ? "**" + o.best.combo.join("** + **") + "** together" : "**" + o.best.code + "**";
    if (o.status !== "captcha" && o.status !== "rate_limited") out.push("I tested " + tested + found + ".");
    const line = o.best.combo ? null : lineDiscount(o.best, o.baseline);
    if (line !== null) {
      const gap = Math.round((o.best.total - (o.baseline - line)) * 100) / 100;
      out.push(
        shown + " is the best: the store takes **" + money(line) + "** off with it (" + percentOff(o.baseline, o.baseline - line) + "). The page's total goes from **" +
          money(o.baseline) + "** to **" + money(o.best.total) + "**, " + money(gap) + " more than the discount alone gives, so the store added another charge with it, such as shipping or tax.",
      );
    } else {
      out.push(
        shown + " is the best: your total drops from **" + money(o.baseline) + "** to **" + money(o.best.total) + "** (you save " +
          money(o.baseline - o.best.total) + ", " + percentOff(o.baseline, o.best.total) + ").",
      );
    }
    out.push(
      o.applied
        ? o.checkout
          ? checkoutLine(o.checkout, o.best, o.baseline, money)
          : discovery?.atCheckout
            ? "It's applied on the checkout page. " + NOTHING_DONE
            : "It's applied to your cart, and I didn't go to checkout."
        : "I couldn't re-apply it, so enter it yourself in the coupon box.",
    );
    if (o.best.conditions) out.push("Conditions seen with it: " + o.best.conditions + ".");
    const swapped = o.applied && o.checkout?.result === "replaced" ? o.checkout : null;
    if (swapped) {
      if (swapped.origin === "guess") out.push("**" + swapped.code + "** was a guess, not a code posted online.");
      else if (swapped.origin === "remembered") out.push("**" + swapped.code + "** worked on this store before.");
    } else if (!o.best.combo && o.best.origin === "guess") out.push("It was a guess, not a code posted online.");
    else if (!o.best.combo && o.best.origin === "remembered") out.push("It worked on this store before.");
  } else if (o.baseline === null && (o.status === "done" || o.status === "stopped")) {
    out.push("I tested " + tested + found + ". The page showed no total, so I couldn't measure savings.");
    if (!o.note) out.push("No code was confirmed.");
  } else if (o.status === "done" || o.status === "stopped") {
    out.push(
      "I tested " + tested + found + " and none lowered your total" + (o.baseline !== null ? " of " + money(o.baseline) : "") + ", so your cart is unchanged." +
        (o.exhausted ? " I couldn't find any more codes to try." : o.untested > 0 ? " " + o.untested + " more codes were left untested." : ""),
    );
    if (discovery?.error && discovery.error.code !== "stopped") out.push("The web search ended early, so other codes may exist.");
    const said = storeSaid(o.attempts);
    if (said) out.push(said);
  }
  const from = whereFrom(o.attempts);
  if (from) out.push(from);
  if (o.note) out.push(o.note);
  return out.join(" ");
}
