// Confirming the winner at checkout (coupon plan step 9, the last one: "A code
// can pass the cart and fail at checkout ('already used'). Confirm the winner
// at checkout when one is reachable; if it fails there, try the next best.").
//
// Runs after the winner was applied on a cart page. It presses the store's own
// Checkout control (goToCheckout: never an express wallet, a pay or an order
// button; stops at a CAPTCHA or a sign-in), reads whether the winner is still
// on the order, and only when it is not, types codes into the checkout's own
// coupon box (the same tester as the cart: findForm never picks a contact,
// address or payment field, and isOrderLike keeps order buttons out). Nothing
// is bought and no details are filled in. Plain code, not model-driven.
import type { Snapshot } from "../snapshot/snapshot";
import { detectCaptcha } from "../safety/classifier";
import {
  checkoutTarget,
  goToCheckout,
  tinySaving,
  type CheckoutCheck,
  type CouponAttempt,
  type CouponPage,
  type CouponTester,
  type TesterError,
} from "./finder";
import { isRejectLine, newLines, showsCode } from "./form";
import { readDiscount, readTotal } from "./money";
import { storeMessage } from "./reasons";

/** Next best codes from the cart tried at checkout when the winner is refused there. */
export const MAX_CHECKOUT_FALLBACKS = 3;
/** How long the checkout gets to draw the winner's discount line after it opens. */
const SETTLE_READS = 4;
const SETTLE_MS = 500;

/** A page that is already a checkout: a run there never presses Checkout again. */
export function looksLikeCheckout(snap: Pick<Snapshot, "url" | "title">): boolean {
  try {
    const u = new URL(snap.url);
    if (/(?:^|\/)checkouts?(?:\/|$|[._-])/i.test(u.pathname) || /^(?:checkout|pay)\./i.test(u.hostname)) return true;
  } catch {
    // Falls through to the title.
  }
  return /^\W*checkout\b/i.test(snap.title.trim());
}

export type CheckoutRead =
  | { state: "on"; discount: number }
  | { state: "listed" }
  | { state: "refused"; message?: string }
  | { state: "missing" };

/**
 * Whether `code` is on the order this checkout page shows: its own discount
 * line (on), its name with no amount (listed), a refusal next to it (refused),
 * or nowhere (missing).
 */
export function readAtCheckout(text: string, code: string): CheckoutRead {
  const discount = readDiscount(text, code, isRejectLine);
  if (discount !== null && discount > 0) return { state: "on", discount };
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const refusals: string[] = [];
  let listed = false;
  lines.forEach((line, i) => {
    if (!showsCode(line, code)) return;
    if (isRejectLine(line)) refusals.push(line);
    else {
      listed = true;
      // "WIN20" on one line, "This code has already been used." under it.
      const next = lines[i + 1];
      if (next && isRejectLine(next)) refusals.push(next);
    }
  });
  if (refusals.length) {
    const message = storeMessage(refusals.join("\n"), isRejectLine);
    return { state: "refused", ...(message ? { message } : {}) };
  }
  return listed ? { state: "listed" } : { state: "missing" };
}

export interface ConfirmInput {
  /** The run's page (its waits run in the worker). */
  page: Pick<CouponPage, "snapshot" | "act">;
  /** The cart page as it is now, with the winner applied. */
  from: Snapshot;
  best: CouponAttempt;
  /** Other codes that lowered the cart total, best first. */
  others: CouponAttempt[];
  /** Opens a tester on the checkout page (openCouponTester with the run's locate). */
  open(): Promise<CouponTester | TesterError>;
  stopped(): boolean;
  /** Why the checkout page's site may not be used (blocked in Settings or by the organization), or null. */
  blocked?(): Promise<string | null>;
  trace(stage: string): void;
  /** The checkout page opened at this address (the run's "page" event). */
  onPage?(url: string): void;
  timeoutMs?: number;
  pollMs?: number;
}

const sameDocument = (a: string, b: string): boolean => a.split("#")[0] === b.split("#")[0];

/** Goes to checkout and confirms the winner there, or puts on the best code the checkout takes. */
export async function confirmAtCheckout(input: ConfirmInput): Promise<CheckoutCheck> {
  const { page, best, trace } = input;
  const refused: CheckoutCheck["refused"] = [];
  const notChecked = (why: NonNullable<CheckoutCheck["why"]>): CheckoutCheck => {
    trace("coupons:confirm not-checked " + why);
    return { result: "not_checked", why, refused };
  };
  if (input.stopped()) return notChecked("stopped");
  if (!checkoutTarget(input.from)) return notChecked("no_page");
  trace("coupons:confirm press");
  const step = await goToCheckout(page, input.from, {
    stopped: input.stopped,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.pollMs !== undefined ? { pollMs: input.pollMs } : {}),
  });
  trace("coupons:confirm " + (step.ok ? "opened" : step.why));
  if (!step.ok) return notChecked(step.why === "sign_in" || step.why === "captcha" || step.why === "stopped" ? step.why : "no_page");
  // An in-page link ("#checkout") is not a checkout page.
  if (sameDocument(step.url, input.from.url)) return notChecked("no_page");
  input.onPage?.(step.url);
  // The checkout can be on another site (shop.app, a payment host): the same block rules as the run's own tab.
  // A check that fails counts as blocked: a safety check never fails open.
  if (input.blocked && (await input.blocked().catch(() => "blocked"))) return notChecked("blocked");
  if (input.stopped()) return notChecked("stopped");

  // The order summary can draw a moment after the page: read a few times until the winner shows.
  let read: CheckoutRead = { state: "missing" };
  let seen = false;
  for (let i = 0; i < SETTLE_READS; i++) {
    if (i > 0) await page.act({ type: "wait", ms: SETTLE_MS }).catch(() => null);
    if (input.stopped()) return notChecked("stopped");
    const snap = await page.snapshot().catch(() => null);
    if (!snap || typeof snap.text !== "string") continue;
    if (detectCaptcha(snap)) return notChecked("captcha");
    seen = true;
    read = readAtCheckout(snap.text, best.code);
    if (read.state === "on" || read.state === "refused") break;
  }
  if (!seen) return notChecked("unreadable");
  trace("coupons:confirm read " + read.state);
  if (read.state === "on") {
    trace("coupons:confirm result confirmed");
    return { result: "confirmed", refused, code: best.code, origin: best.origin, saving: read.discount };
  }
  // Listed with no amount: typing it again could take it off, so the user checks it.
  if (read.state === "listed") {
    trace("coupons:confirm result unclear");
    return { result: "unclear", refused, code: best.code, origin: best.origin };
  }

  const tester = await input.open().catch((): TesterError => ({ error: "error", message: "" }));
  if ("error" in tester) {
    trace("coupons:confirm tester " + tester.error);
    if (tester.error === "captcha") return notChecked("captcha");
    if (tester.error === "stopped" || input.stopped()) return notChecked("stopped");
    if (read.state === "refused") {
      refused.push({ code: best.code, ...(read.message ? { message: read.message } : {}) });
      trace("coupons:confirm result refused");
      return { result: "refused", refused };
    }
    trace("coupons:confirm result missing");
    return { result: "missing", refused };
  }
  const baseline = tester.baseline;
  if (baseline === null) return notChecked("unreadable");
  const floor = baseline - tinySaving(baseline);
  // One code into the checkout's coupon box: the total it gives there, or the store's words when it said no.
  const put = async (code: string): Promise<{ total: number } | { total: null; message?: string; said: boolean }> => {
    const before = await page.snapshot().catch(() => null);
    const total = await tester.apply(code, undefined, input.stopped()).catch(() => null);
    let after: Snapshot | null = null;
    let there: CheckoutRead | null = null;
    if (total !== null && total < floor) {
      // A cart API can take a code the checkout page still refuses: the page itself must show it.
      if (tester.method !== "page") await tester.finish(code).catch(() => undefined);
      for (let i = 0; i < SETTLE_READS; i++) {
        if (i > 0) await page.act({ type: "wait", ms: SETTLE_MS }).catch(() => null);
        after = await page.snapshot().catch(() => null);
        if (!after || typeof after.text !== "string") continue;
        there = readAtCheckout(after.text, code);
        const shown = readTotal(after.text)?.amount;
        if (there.state === "on" || (there.state !== "refused" && shown !== undefined && shown < floor)) return { total };
        if (there.state === "refused") break;
      }
    } else {
      after = await page.snapshot().catch(() => null);
      there = after && typeof after.text === "string" ? readAtCheckout(after.text, code) : null;
    }
    const message =
      (there?.state === "refused" ? there.message : undefined) ?? (before && after ? (storeMessage(newLines(before.text, after.text), isRejectLine) ?? undefined) : undefined);
    return { total: null, ...(message ? { message } : {}), said: !!message || there?.state === "refused" };
  };
  const done = async (code: string | null): Promise<void> => void (await tester.finish(code).catch(() => undefined));
  const saved = async (code: string, total: number): Promise<number> => {
    const line = tester.discount ? await tester.discount(code).catch(() => null) : null;
    return line ?? Math.round((baseline - total) * 100) / 100;
  };

  if (input.stopped()) return notChecked("stopped");
  const first = await put(best.code);
  trace("coupons:confirm try 0 " + (first.total !== null ? "ok" : first.said ? "refused" : "none"));
  if (first.total !== null) {
    const saving = await saved(best.code, first.total);
    await done(best.code);
    trace("coupons:confirm result reapplied");
    return { result: "reapplied", refused, code: best.code, origin: best.origin, saving, baseline };
  }
  // The store's refusal, at the first read or after Apply, is what sends the run to the next code.
  const said = first.said || read.state === "refused";
  // The checkout's first words about the code (why it dropped a code the cart took) come before its answer to the retype.
  const message = (read.state === "refused" ? read.message : undefined) ?? first.message;
  if (!said) {
    await done(null);
    trace("coupons:confirm result missing");
    return { result: "missing", refused };
  }
  refused.push({ code: best.code, ...(message ? { message } : {}) });
  const next = input.others.filter((a) => !a.combo && a.code !== best.code).slice(0, MAX_CHECKOUT_FALLBACKS);
  for (const [i, other] of next.entries()) {
    if (input.stopped()) {
      await done(null);
      return notChecked("stopped");
    }
    const r = await put(other.code);
    trace("coupons:confirm try " + (i + 1) + " " + (r.total !== null ? "ok" : r.said ? "refused" : "none"));
    if (r.total !== null) {
      const saving = await saved(other.code, r.total);
      await done(other.code);
      trace("coupons:confirm result replaced");
      return { result: "replaced", refused, code: other.code, origin: other.origin, saving, baseline };
    }
    refused.push({ code: other.code, ...(r.message ? { message: r.message } : {}) });
  }
  await done(null);
  if (input.stopped()) return notChecked("stopped");
  trace("coupons:confirm result refused");
  return { result: "refused", refused };
}
