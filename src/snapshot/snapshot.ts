// Page snapshot builder (T008). Walks a minimal node tree, never the live DOM
// directly, so it unit-tests without a browser. `fromElement` adapts a DOM
// element. Page text is untrusted data; sensitive field values never leave here.

export interface SnapNode {
  tag: string;
  attrs: Record<string, string>;
  /** Text content, for the "#text" pseudo-tag only. */
  text?: string;
  children: SnapNode[];
  /** Set by the DOM adapter when computed style hides the node. */
  hidden?: boolean;
  /** Current value of a form control (property, not attribute). */
  value?: string;
  /** Scout mode: no control by markup, but the page treats it as one (pointer cursor, onclick, tabindex). */
  clickable?: boolean;
  /** Scout mode: a visible label standing in for a radio or checkbox the page hides. */
  proxy?: { role: "radio" | "checkbox"; checked: boolean };
  /** Scout mode: the control's label from aria-labelledby or the label that wraps it. */
  label?: string;
  /** Scout mode: text right before an unlabeled field ("City" in the table cell before it). */
  hint?: string;
}

export interface SnapElement {
  ref: string;
  tag: string;
  role: string;
  name: string;
  type?: string;
  value?: string;
  redacted?: boolean;
  disabled?: boolean;
  href?: string;
  /** aria-expanded on a toggle: false while what it controls is collapsed. */
  expanded?: boolean;
  selected?: boolean;
  choices?: string[];
  /** Scout mode: the form will not send while this is empty. */
  required?: boolean;
  /** Scout mode: why the browser rejects the current value. */
  invalid?: string;
}

export interface Snapshot {
  url: string;
  title: string;
  text: string;
  elements: SnapElement[];
  truncated: boolean;
  couponDialog?: boolean;
  /** Part 3: the visible area in CSS pixels, set by the content script. */
  scroll?: { x: number; y: number };
  viewport?: { width: number; height: number };
}

export interface SnapshotOptions {
  url: string;
  title: string;
  maxTextChars?: number;
  maxElements?: number;
  couponScope?: boolean;
  taskScope?: boolean;
  /** Called per element so the action executor (T009) can resolve refs. */
  onRef?: (ref: string, node: SnapNode) => void;
}

export const DEFAULT_MAX_TEXT_CHARS = 20_000;
export const DEFAULT_MAX_ELEMENTS = 200;
const MAX_NAME = 120;
const MAX_VALUE = 200;
export const REDACTED = "[REDACTED]";

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "head", "iframe"]);
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "nav", "aside",
  "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "form", "table", "tr",
  "br", "label", "fieldset", "blockquote", "pre",
]);
const SENSITIVE_HINT =
  /card|cc[-_ ]?(num|number|exp|csc)|cvv|cvc|csc|security[-_ ]?code|ssn|social[-_ ]?security|passw|passcode|(?:^|[^a-z])pin(?:[^a-z]|$)|otp|one[-_ ]?time/i;
const SENSITIVE_AUTOCOMPLETE = /cc-|current-password|new-password|one-time-code/i;
// "Discount code or gift card" is a coupon box, not a card field. A field that
// only says "gift card" (number, PIN) stays redacted.
const COUPON_HINT = /discount|coupon|promo|voucher|reduction/i;
const GIFT_CARD = /gift[-_ ]?card/gi;
const INPUT_ROLES: Record<string, string> = {
  button: "button",
  submit: "button",
  reset: "button",
  image: "button",
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  search: "searchbox",
};
const BUTTON_TYPES = ["button", "submit", "reset", "image"];

export function isSensitiveField(node: SnapNode): boolean {
  if (node.tag !== "input" && node.tag !== "textarea" && node.tag !== "select") return false;
  const type = (node.attrs.type ?? "text").toLowerCase();
  if (type === "password") return true;
  if (SENSITIVE_AUTOCOMPLETE.test(node.attrs.autocomplete ?? "")) return true;
  const hint = [node.attrs.name, node.attrs.id, node.attrs["aria-label"], node.attrs.placeholder].join(" ");
  return SENSITIVE_HINT.test(COUPON_HINT.test(hint) ? hint.replace(GIFT_CARD, " ") : hint);
}

function roleOf(node: SnapNode): string | null {
  const explicit = node.attrs.role;
  if (node.tag === "a") return node.attrs.href !== undefined ? "link" : node.clickable ? "clickable" : null;
  if (node.tag === "button" || node.tag === "summary") return "button";
  if (node.tag === "select") return "combobox";
  if (node.tag === "textarea") return "textbox";
  if (node.tag === "input") {
    const type = (node.attrs.type ?? "text").toLowerCase();
    if (type === "hidden") return null;
    return INPUT_ROLES[type] ?? "textbox";
  }
  if (explicit && WIDGET_ROLES.test(explicit)) {
    return explicit;
  }
  if (node.proxy) return node.proxy.role;
  return node.clickable ? "clickable" : null;
}

const WIDGET_ROLES = /^(button|link|checkbox|radio|tab|menuitem|menuitemradio|menuitemcheckbox|option|switch|textbox|combobox)$/;
/** More widget roles, listed in Scout mode only so coupon snapshots keep their refs. */
const TASK_ROLES = /^(searchbox|slider|spinbutton|treeitem)$/;

function hasControl(node: SnapNode): boolean {
  return node.children.some((c) => c.tag !== "#text" && (roleOf(c) !== null || hasControl(c)));
}

function isHidden(node: SnapNode): boolean {
  if (node.hidden) return true;
  const a = node.attrs;
  if (a.hidden !== undefined || a["aria-hidden"] === "true") return true;
  return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style ?? "");
}

/** An icon's <title> names the control that holds it ("Remove discount" on an × button); the rest of an SVG is drawing. */
function svgTitle(svg: SnapNode): string {
  const title = svg.children.find((c) => c.tag === "title" && !isHidden(c));
  return title ? title.children.map((c) => (c.tag === "#text" ? (c.text ?? "") : "")).join(" ") : "";
}

function collectText(node: SnapNode): string {
  if (node.tag === "#text") return node.text ?? "";
  if (isHidden(node)) return "";
  if (node.tag === "svg") return svgTitle(node);
  if (SKIP_TAGS.has(node.tag)) return "";
  // Never let a sensitive field's content leak into a name.
  if (isSensitiveField(node)) return "";
  const text = node.children.map(collectText).join(" ");
  return node.attrs["aria-label"] ? (spelledOut(node, text) ?? text) : text;
}

/**
 * Text split into one span per character (Shopify checkout prices) carries the
 * whole string in aria-label: "$170.00", not "$ 1 7 0 . 0 0". Null otherwise.
 */
function spelledOut(node: SnapNode, text: string): string | null {
  const label = node.attrs["aria-label"];
  if (!label || node.children.length < 2 || roleOf(node) !== null || hasControl(node)) return null;
  return text.replace(/\s+/g, "") === label.replace(/\s+/g, "") ? label : null;
}

function squash(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

function nameOf(node: SnapNode, labels: Map<string, string>): string {
  const a = node.attrs;
  const own = a["aria-label"] || node.label || (a.id && labels.get(a.id)) || a.title || a.placeholder || a.alt;
  if (own) return squash(own, MAX_NAME);
  if (node.tag === "input") {
    const type = (a.type ?? "text").toLowerCase();
    if (BUTTON_TYPES.includes(type)) return squash(node.value ?? a.value ?? "", MAX_NAME);
    return squash(node.hint || (a.name ?? ""), MAX_NAME);
  }
  if (node.tag === "select" || node.tag === "textarea") return squash(node.hint ?? "", MAX_NAME);
  return squash(collectText(node), MAX_NAME);
}

function findLabels(node: SnapNode, out: Map<string, string>): void {
  if (SKIP_TAGS.has(node.tag) || isHidden(node)) return;
  if (node.tag === "label" && node.attrs.for) out.set(node.attrs.for, collectText(node));
  for (const c of node.children) findLabels(c, out);
}

// Scope coupon actions before truncation so a long background page cannot
// hide a portal-mounted dialog or supply an unrelated total or Apply button.
function couponDialog(node: SnapNode): SnapNode | undefined {
  if (isHidden(node) || SKIP_TAGS.has(node.tag)) return;
  for (let i = node.children.length - 1; i >= 0; i--) {
    const dialog = couponDialog(node.children[i]!);
    if (dialog) return dialog;
  }
  if ((node.tag === "dialog" && node.attrs.open !== undefined) || node.attrs["aria-modal"] === "true" || node.attrs.role === "dialog") {
    return node;
  }
  return undefined;
}

export function buildSnapshot(root: SnapNode, opts: SnapshotOptions): Snapshot {
  const dialog = opts.couponScope && couponDialog(root);
  if (dialog) root = dialog;
  const maxText = opts.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const maxEls = opts.maxElements ?? DEFAULT_MAX_ELEMENTS;
  const labels = new Map<string, string>();
  findLabels(root, labels);

  const parts: string[] = [];
  let used = 0;
  let truncated = false;
  const elements: SnapElement[] = [];

  const push = (s: string): void => {
    if (!s || used >= maxText) return;
    if (used + s.length > maxText) {
      parts.push(s.slice(0, maxText - used));
      used = maxText;
      truncated = true;
      return;
    }
    parts.push(s);
    used += s.length;
  };

  // Menus and dialogs are often mounted at the very end of a long document.
  // Visit them first so the element cap cannot hide the newly opened controls.
  const foreground = new Set<SnapNode>();
  function findForeground(node: SnapNode): void {
    if (node.tag === "#text" || isHidden(node) || SKIP_TAGS.has(node.tag)) return;
    if (node.attrs["aria-modal"] === "true" || (node.tag === "dialog" && node.attrs.open !== undefined)
        || /^(dialog|alertdialog|menu|listbox)$/.test(node.attrs.role ?? "")) {
      foreground.add(node);
      return;
    }
    for (const child of node.children) findForeground(child);
  }
  const walk = (node: SnapNode, wrappingLabel = ""): void => {
    if (foreground.has(node)) return;
    if (node.tag === "#text") {
      push(squash(node.text ?? "", maxText));
      return;
    }
    if (SKIP_TAGS.has(node.tag) || isHidden(node)) return;

    let role = roleOf(node);
    // Scout mode: a tab, menu item or switch built from a button or link is what its role says.
    const widget = node.attrs.role;
    if (opts.taskScope && role && (node.tag === "a" || node.tag === "button") && widget && WIDGET_ROLES.test(widget) && widget !== "button" && widget !== "link") role = widget;
    if (opts.taskScope && !role && widget && TASK_ROLES.test(widget)) role = widget;
    const sensitive = isSensitiveField(node);
    if (role) {
      if (elements.length >= maxEls) {
        truncated = true;
      } else {
        const ref = "e" + (elements.length + 1);
        const el: SnapElement = { ref, tag: node.tag, role, name: nameOf(node, labels) };
        if (opts.couponScope && !sensitive && (node.tag === "input" || node.tag === "textarea")) {
          const a = node.attrs;
          const hint = [a.placeholder, a.id && labels.get(a.id), wrappingLabel, a.name, a.id].find((v) => v && COUPON_HINT.test(v));
          if (hint && !COUPON_HINT.test(el.name)) el.name = squash(el.name + " " + hint, MAX_NAME);
          if (a.readonly !== undefined || a["aria-disabled"] === "true") el.disabled = true;
        }
        if (node.tag === "input") el.type = (node.attrs.type ?? "text").toLowerCase();
        if (node.attrs.disabled !== undefined) el.disabled = true;
        if (node.tag === "a") el.href = squash(node.attrs.href ?? "", MAX_VALUE);
        if (node.attrs["aria-expanded"] === "true" || node.attrs["aria-expanded"] === "false") el.expanded = node.attrs["aria-expanded"] === "true";
        if (opts.taskScope && !sensitive) {
          const selected = node.attrs["aria-selected"] ?? node.attrs["aria-checked"] ?? node.attrs["aria-pressed"];
          if (selected === "true" || selected === "false") el.selected = selected === "true";
          if (node.attrs["aria-disabled"] === "true") el.disabled = true;
          if (node.proxy) el.selected = node.proxy.checked;
        }
        if (sensitive) {
          el.redacted = true;
          el.value = REDACTED;
        } else if (
          (node.tag === "input" || node.tag === "textarea" || node.tag === "select") &&
          !BUTTON_TYPES.includes(el.type ?? "")
        ) {
          const v = node.value ?? node.attrs.value;
          if (v) el.value = squash(v, MAX_VALUE);
        }
        elements.push(el);
        opts.onRef?.(ref, node);
        push(`[${ref} ${role}${el.name ? ": " + el.name : ""}]`);
      }
      // Control content is already in the name or value; do not repeat it.
      if (node.tag === "button" || node.tag === "a" || node.tag === "textarea" || node.tag === "select" || role === "clickable" || node.proxy) return;
    }
    if (sensitive) return;
    const spelled = !role && node.attrs["aria-label"] ? spelledOut(node, node.children.map(collectText).join(" ")) : null;
    if (spelled !== null) {
      push(squash(spelled, maxText));
      return;
    }

    const block = BLOCK_TAGS.has(node.tag);
    if (block) push("\n");
    const label = opts.couponScope && node.tag === "label" ? collectText(node) : wrappingLabel;
    for (const c of node.children) walk(c, label);
    if (block) push("\n");
  };
  if (opts.taskScope) {
    findForeground(root);
    const panels = [...foreground].reverse();
    foreground.clear();
    for (const panel of panels) {
      walk(panel);
      foreground.add(panel);
    }
  }
  walk(root);

  const text = parts
    .join(" ")
    .replace(/[ \t]*\n[ \t\n]*/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { url: opts.url, title: opts.title, text, elements, truncated, ...(dialog ? { couponDialog: true } : {}) };
}

export interface DomOptions {
  /**
   * Scout mode: also read open shadow roots, find the things a page makes
   * clickable without marking them up as controls, and work out field labels
   * the way a person reading the page would.
   */
  rich?: boolean;
}

const NATIVE_CONTROL = "a[href],button,input,select,textarea,summary,[contenteditable='true'],[contenteditable='']," +
  "[role='button'],[role='link'],[role='checkbox'],[role='radio'],[role='tab'],[role='menuitem'],[role='menuitemradio'],[role='menuitemcheckbox']," +
  "[role='option'],[role='switch'],[role='textbox'],[role='combobox'],[role='searchbox'],[role='slider'],[role='spinbutton'],[role='treeitem']";
const LABELABLE = /^(input|select|textarea)$/;

function shortText(s: string | null | undefined): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > 0 && t.length <= 80 ? t : "";
}

/** Rendered, and not code or styling. */
function shown(el: Element): boolean {
  return !/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(el.tagName) && el.getClientRects().length > 0;
}

/** The label a person would read for this field: aria-labelledby, then the label wrapped around it. */
function domLabel(el: Element): string {
  const ids = el.getAttribute("aria-labelledby");
  if (ids) {
    const root = el.getRootNode() as Document | ShadowRoot;
    const text = ids.split(/\s+/).map((id) => {
      const named = id ? root.getElementById?.(id) : null;
      return named && shown(named) ? named.textContent ?? "" : "";
    }).join(" ");
    if (shortText(text)) return shortText(text);
  }
  if (!LABELABLE.test(el.tagName.toLowerCase())) return "";
  const wrap = el.closest("label");
  if (!wrap) return "";
  // The label's own words, without the text of controls inside it (a select's options).
  let text = "";
  const read = (n: Node): void => {
    if (n.nodeType === 3) text += n.textContent ?? "";
    else if (n.nodeType === 1 && !LABELABLE.test((n as Element).tagName.toLowerCase()) && (n as Element).tagName !== "BUTTON") n.childNodes.forEach(read);
  };
  read(wrap);
  return shortText(text);
}

/** Text just before an unlabeled field: its previous sibling, or the cell or block before its own. */
function domHint(el: Element): string {
  let at: Element | null = el;
  for (let depth = 0; at && depth < 3; depth++, at = at.parentElement) {
    for (let prev = at.previousSibling; prev; prev = prev.previousSibling) {
      // Only words a person can see next to the field.
      if (prev.nodeType === 8 || (prev.nodeType === 1 && !shown(prev as Element))) continue;
      if (prev.nodeType === 1 && (prev as Element).querySelector?.("input,select,textarea,button")) return "";
      if (prev.nodeType === 1 && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test((prev as Element).tagName)) return "";
      const text = shortText(prev.textContent);
      if (text) return text;
      if ((prev.textContent ?? "").trim()) return "";
    }
  }
  return "";
}

/**
 * Adapt a live DOM element. Content script only; not unit-tested (no DOM in Vitest).
 * `map` records which element each node came from, so refs can be resolved (T009).
 */
export function fromElement(el: Element, map?: Map<SnapNode, Element>, opts: DomOptions = {}, parentCursor = ""): SnapNode {
  const attrs: Record<string, string> = {};
  for (const a of Array.from(el.attributes)) attrs[a.name.toLowerCase()] = a.value;
  const tag = el.tagName.toLowerCase();
  const node: SnapNode = { tag, attrs, children: [] };
  map?.set(node, el);
  let cursor = parentCursor;
  if (el instanceof HTMLElement) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") node.hidden = true;
    cursor = cs.cursor;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    node.value = el.value;
  }
  // Scout's own overlay (its Stop pill) is not part of the page.
  if (opts.rich && attrs["data-scout-overlay"] !== undefined) node.hidden = true;
  if (node.hidden) return node;
  if (opts.rich && el instanceof HTMLElement) {
    const label = domLabel(el);
    if (label) node.label = label;
    if (LABELABLE.test(tag)) {
      if (!label && !attrs["aria-label"] && !attrs.placeholder && !attrs.title && !(el as HTMLInputElement).labels?.length) {
        const hint = domHint(el);
        if (hint) node.hint = hint;
      }
    } else if (el instanceof HTMLLabelElement) {
      // Styled radios and checkboxes: the real input is hidden and the label is what a person presses.
      const control = el.control;
      if (control instanceof HTMLInputElement && (control.type === "radio" || control.type === "checkbox") && !control.disabled
          && (control.getClientRects().length === 0 || getComputedStyle(control).visibility === "hidden")) {
        node.proxy = { role: control.type, checked: control.checked };
      }
    } else if (tag !== "html" && tag !== "body" && !el.matches(NATIVE_CONTROL) && !el.isContentEditable
        && (attrs.onclick !== undefined || (attrs.tabindex !== undefined && Number(attrs.tabindex) >= 0) || (cursor === "pointer" && parentCursor !== "pointer"))
        && el.getClientRects().length > 0 && !el.querySelector(NATIVE_CONTROL + ",label") && !el.closest("a[href],button,label")
        // A control's words fit in its name. A focusable article or scrolling region is page text, and stays text.
        && (el.textContent ?? "").replace(/\s+/g, " ").trim().length <= MAX_NAME) {
      node.clickable = true;
    }
  }
  // What is rendered: a shadow root in place of the host's children, and a
  // slot's assigned nodes in place of its fallback content.
  const shadow = opts.rich ? el.shadowRoot : null;
  const assigned = opts.rich && el instanceof HTMLSlotElement ? el.assignedNodes({ flatten: true }) : [];
  const kids = shadow ? Array.from(shadow.childNodes) : assigned.length ? assigned : Array.from(el.childNodes);
  for (const child of kids) {
    if (child.nodeType === 3) {
      node.children.push({ tag: "#text", attrs: {}, text: child.textContent ?? "", children: [] });
    } else if (child.nodeType === 1) {
      node.children.push(fromElement(child as Element, map, opts, cursor));
    }
  }
  return node;
}
