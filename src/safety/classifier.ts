// Safety layer (T011, Part 3 spec 8.4): decides which actions need the user's
// confirmation and when to hard-stop. Pure functions over what the page
// reports for the target (the snapshot element, or the probe for a
// coordinate click), no DOM, so it unit-tests without a browser. The decision
// is made here on the device, by the action type and its target; a server
// "pre-approved" flag never skips it.
import type { Action } from "../actions/executor";
import type { TaskAction } from "../actions/vocabulary";
import { hostOf, normalizeSite, siteMatches } from "../permissions/gate";
import type { SnapElement, Snapshot } from "../snapshot/snapshot";

export type SensitiveKind = "payment" | "login" | "send" | "personal_data" | "destructive" | "download" | "account" | "leave_site";

export interface Classification {
  sensitive: boolean;
  kind?: SensitiveKind;
  /** Short user-facing reason shown in the confirmation. */
  reason?: string;
}

/** What is known about the element an action targets. */
export interface TargetInfo {
  name: string;
  role?: string;
  tag?: string;
  type?: string;
  href?: string;
  redacted?: boolean;
  inForm?: boolean;
  /** The form is the site's own search box (src/actions/task-dom.ts): running a search sends nothing personal. */
  search?: boolean;
}

export const KIND_LABEL: Record<SensitiveKind, string> = {
  payment: "purchases and payments",
  login: "signing in and passwords",
  send: "sending and posting",
  personal_data: "submitting forms",
  destructive: "deleting",
  download: "downloads",
  account: "account settings",
  leave_site: "opening other sites",
};

const RULES: Array<{ kind: SensitiveKind; reason: string; test: RegExp }> = [
  {
    kind: "payment",
    reason: "This looks like it places an order or makes a payment.",
    test: /\b(place\s+(your\s+)?order|buy\s+(now|(?:more\s+|additional\s+)?credits)|(?:upgrade|switch|change)\s+(?:my\s+)?subscription|pay(\s+now)?|purchase|complete\s+(order|purchase)|confirm\s+(order|purchase|payment)|checkout|subscribe|add\s+payment|donate)\b/i,
  },
  {
    kind: "login",
    reason: "This looks like it signs in, signs up, or changes a password.",
    test: /\b(sign\s*in|log\s*in|login|sign\s*up|register|create\s+account|reset\s+password|change\s+password|new\s+password|log\s*out|sign\s*out)\b/i,
  },
  {
    kind: "destructive",
    reason: "This looks like it deletes or closes something.",
    test: /\b(delete|remove\s+account|close\s+account|deactivate|erase|discard|cancel\s+(subscription|account|order|plan))\b/i,
  },
  {
    kind: "account",
    reason: "This looks like it changes account settings.",
    test: /\b(save\s+(settings|changes|profile|preferences)|update\s+(account|profile|settings|email|address)|change\s+(email|address|plan|settings)|account\s+settings)\b/i,
  },
  {
    kind: "send",
    reason: "This looks like it sends or publishes something.",
    test: /\b(send|post|publish|reply|tweet|share|submit\s+(message|comment|review)|email|comment)\b/i,
  },
  {
    kind: "download",
    reason: "This looks like it downloads or runs a file.",
    test: /\b(download|export|install|open\s+file|run)\b/i,
  },
];

const FILE_HREF = /\.(pdf|zip|dmg|pkg|exe|msi|csv|xlsx?|docx?|apk|sh|ipa)(\?|#|$)/i;

const CAPTCHA =
  /captcha|not\s+a\s+robot|(?:verify|confirm)\s+(?:that\s+)?you(?:\s+are|['\u2019]re)\s+(?:a\s+)?human|are\s+you\s+(?:a\s+)?(?:human|robot)|\bi\s*(?:am|['\u2019]m)\s+(?:a\s+)?human\b|human\s+verification|press\s+(?:and|&)\s+hold/i;
/** The badge text on pages that only use invisible reCAPTCHA (sign-in forms): no check is shown. */
const CAPTCHA_BADGE = /(?:protected|secured)\s+by\s+re\s*captcha[^.]*\.?|re\s*captcha\s+and\s+the\s+google\s+privacy\s+policy[^.]*\.?/gi;

export function detectCaptcha(snap: Snapshot): boolean {
  if (CAPTCHA.test(snap.title) || CAPTCHA.test(snap.text.replace(CAPTCHA_BADGE, ""))) return true;
  return snap.elements.some((e) => CAPTCHA.test(e.name) || (e.href !== undefined && /captcha/i.test(e.href)));
}

const ACTIVATES = new Set(["click", "double_click", "right_click"]);
const INPUTS = new Set(["type", "fill_field"]);
/** Tag, role or input type of something a key press activates like a click. */
const PRESSABLE = /\b(button|a|link|checkbox|submit|image)\b/;

/** Activating this element (click, Enter) does something sensitive? */
export function classifyActivation(el: TargetInfo): Classification {
  const label = el.name + " " + (el.href ?? "");
  for (const rule of RULES) {
    if (rule.test.test(label)) return { sensitive: true, kind: rule.kind, reason: rule.reason };
  }
  if (!el.search && (el.type === "submit" || ((el.role === "button" || el.role === "generic" || el.role === "clickable") && el.inForm && /\b(submit|continue|next|apply|save|confirm|go)\b/i.test(el.name)))) {
    return { sensitive: true, kind: "personal_data", reason: "This submits a form, which may send personal information." };
  }
  if (el.href !== undefined && FILE_HREF.test(el.href)) {
    return { sensitive: true, kind: "download", reason: "This looks like it downloads a file." };
  }
  return { sensitive: false };
}

/** A snapshot element as the classifier's target description. */
export function targetFromElement(el: SnapElement): TargetInfo {
  return {
    name: el.name,
    role: el.role,
    tag: el.tag,
    ...(el.type !== undefined ? { type: el.type } : {}),
    ...(el.href !== undefined ? { href: el.href } : {}),
    ...(el.redacted ? { redacted: true } : {}),
  };
}

/**
 * Classifies a coupon-finder action (src/actions/executor.ts) by its ref in
 * the snapshot. Navigate, scroll, and wait never need approval; a ref the
 * snapshot lacks acts on nothing, so it needs none either.
 */
export function classifyAction(action: Action, snap: Snapshot): Classification {
  if (action.type === "navigate" || action.type === "scroll" || action.type === "wait") return { sensitive: false };
  const el = snap.elements.find((e) => e.ref === action.ref);
  if (!el) return { sensitive: false };
  if (action.type === "type" || action.type === "select") {
    return el.redacted ? { sensitive: true, kind: "login", reason: "This field holds a password, card number, or similar secret." } : { sensitive: false };
  }
  return classifyActivation(targetFromElement(el));
}

/**
 * Classifies a Scout mode action from what the page reports about its target.
 * Scrolling, waiting, screenshots, and dragging never need confirmation;
 * opening an address is checked by `classifyNavigation` (blocked sites are
 * refused before navigate runs).
 * Typing into a password, card, or similar field does; so does Enter inside a
 * form, which submits it, and Enter or Space on a button or link, which clicks it. A missing target acts on nothing, so it needs no
 * confirmation either (the executor reports no_target).
 */
export function classifyTaskAction(action: TaskAction, target: TargetInfo | null): Classification {
  if (action.type === "right_click") return { sensitive: false };
  if (ACTIVATES.has(action.type)) {
    if (!target) return { sensitive: false };
    const c = classifyActivation(target);
    // A coordinate click on something the page's structure cannot name: there
    // was no way to check it, so ask (ported from the parallel Part 3 branch).
    const t = (action as { target?: unknown }).target;
    // The same goes for something the page only made clickable, with no words at all.
    const unmarked = target.role === "generic" || target.role === "clickable";
    if (!c.sensitive && typeof t === "object" && t !== null && ("x" in t || unmarked) && !target.name.trim()) {
      return { sensitive: true, kind: "personal_data", reason: "This clicks something the page's structure does not identify." };
    }
    return c;
  }
  if (INPUTS.has(action.type)) {
    if (target?.redacted) return { sensitive: true, kind: "login", reason: "This field holds a password, card number, or similar secret." };
    return { sensitive: false };
  }
  // Enter or Space on a button or link is a click (task-dom's key action calls
  // el.click()), so it gets the click's check (audit 2026-11-10).
  if (action.type === "key" && (action.key === "Enter" || action.key === " ") && target && PRESSABLE.test((target.tag ?? "") + " " + (target.role ?? "") + " " + (target.type ?? ""))) {
    const c = classifyActivation(target);
    if (c.sensitive) return c;
  }
  if (action.type === "key" && action.key === "Enter" && target?.inForm && !target.search && !/^(textarea)$/i.test(target.tag ?? "")) {
    return { sensitive: true, kind: "personal_data", reason: "Pressing Enter here submits the form." };
  }
  return { sensitive: false };
}

/** "www.shop.com" and "checkout.shop.com" are one site; "evil.example" is another. */
function sameSite(host: string, known: string): boolean {
  const a = host.replace(/^www\./, "");
  const b = known.replace(/^www\./, "");
  return siteMatches(a, b) || siteMatches(b, a);
}

/** Sites the user's own task names ("go to google.com"). */
export function sitesNamed(goal: string): string[] {
  return [...goal.matchAll(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)].flatMap((m) => normalizeSite(m[0]) ?? []);
}

/**
 * Scout mode's navigate to an address the model chose. A page can hide
 * instructions that put what Scout read into a link to another site (prompt
 * injection), so opening a site other than the ones the task is already on,
 * the user approved, or the task names is asked first (audit 2026-10-24).
 */
export function classifyNavigation(url: string, known: readonly string[], goal: string): Classification {
  const host = hostOf(url);
  if (!host) return { sensitive: false };
  if ([...known, ...sitesNamed(goal)].some((k) => sameSite(host, k))) return { sensitive: false };
  return { sensitive: true, kind: "leave_site", reason: "This opens " + host + ", another site. Pages can try to trick Scout into sending what it sees elsewhere." };
}
