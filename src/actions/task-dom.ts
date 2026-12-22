// DOM adapter for Scout mode actions (Part 3, spec 11 fallback column: DOM
// events from a content script; Safari has no browser-level input automation
// for extensions). Content script only; exercised by Playwright
// (tests/e2e/overlay.spec.ts), not Vitest. Every action here is synchronous,
// so a Stop that lands between two actions never finds one half done.
import type { ProbeResult, TaskPage } from "./task";
import type { ScrollDirection, Target } from "./vocabulary";
import { isSensitiveField, type SnapNode } from "../snapshot/snapshot";
import { fieldValue, matchOption, optionHelp } from "./values";

const TEXT_INPUT_TYPES = new Set(["text", "email", "search", "tel", "url", "number", "password", "date", "time", "month", "week", "datetime-local", ""]);
/** Not typed into, but set to a value all the same. */
const VALUE_INPUT_TYPES = new Set(["range", "color"]);
const MAX_NAME = 120;

const squash = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);

function roleOf(el: Element): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "select") return "combobox";
  if (tag === "textarea") return "textbox";
  if (tag === "input") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return type === "submit" || type === "button" || type === "reset" || type === "image" ? "button" : type === "checkbox" || type === "radio" ? type : "textbox";
  }
  if ((el as HTMLElement).isContentEditable) return "textbox";
  return "generic";
}

function nameOf(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  const by = el.getAttribute("aria-labelledby");
  const named = by ? by.split(/\s+/).map((id) => (id ? root.getElementById?.(id)?.textContent ?? "" : "")).join(" ").trim() : "";
  const a = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt");
  if (a) return squash(a);
  // A label from elsewhere on the page never replaces what a button visibly says:
  // the Allow question is decided on this name ("Order summary" must not hide "Place order").
  if (named && !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) {
    const own = (el as HTMLElement).innerText ?? el.textContent ?? "";
    return squash(named.includes(own.trim()) ? named : named + " " + own);
  }
  if (named) return squash(named);
  const id = el.getAttribute("id");
  if (id) {
    const label = root.querySelector?.('label[for="' + CSS.escape(id) + '"]');
    if (label?.textContent) return squash(label.textContent);
  }
  if (el instanceof HTMLInputElement) {
    const type = (el.type || "text").toLowerCase();
    if (type === "submit" || type === "button" || type === "reset") return squash(el.value || "");
    return squash(el.closest("label")?.textContent ?? el.name ?? "");
  }
  // An icon's <title> is its only words ("Close" on an × drawn in SVG).
  return squash(((el as HTMLElement).innerText ?? el.textContent ?? "") || (el.querySelector("svg title")?.textContent ?? ""));
}

function snapNode(el: Element): SnapNode {
  const attrs: Record<string, string> = {};
  for (const a of Array.from(el.attributes)) attrs[a.name.toLowerCase()] = a.value;
  return { tag: el.tagName.toLowerCase(), attrs, children: [] };
}

/** The interactive element at or around a node: a click on a label's text hits the control. */
function interactive(el: Element): Element {
  // A hit inside a web component's shadow root may belong to a control outside it.
  for (let at: Element | null = el; at; ) {
    const hit = at.closest(INTERACTIVE);
    if (hit) return hit;
    const root = at.getRootNode();
    at = root instanceof ShadowRoot ? root.host : null;
  }
  return el;
}

const INTERACTIVE = 'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="combobox"], [role="switch"], [role="textbox"], [contenteditable=""], [contenteditable="true"]';

/**
 * The site's own search box: one search field and nothing personal, sent to
 * this same site. Running it tells the site nothing but the search words.
 */
function isSearchForm(form: HTMLFormElement): boolean {
  let action: URL;
  try {
    action = new URL(form.getAttribute("action") || location.href, location.href);
  } catch {
    return false;
  }
  if (action.origin !== location.origin) return false;
  // A search only reads: it is a GET, and no button may send it somewhere else or some other way.
  if ((form.getAttribute("method") ?? "get").trim().toLowerCase() !== "get") return false;
  if (form.querySelector("[formaction], [formmethod]")) return false;
  let field: HTMLInputElement | null = null;
  for (const c of Array.from(form.elements)) {
    if (c.hasAttribute("formaction") || c.hasAttribute("formmethod")) return false;
    if (c instanceof HTMLButtonElement || c instanceof HTMLFieldSetElement || c instanceof HTMLOutputElement) continue;
    if (!(c instanceof HTMLInputElement)) return false;
    const type = (c.type || "text").toLowerCase();
    if (type === "hidden" || type === "submit" || type === "button" || type === "reset") continue;
    if ((type !== "text" && type !== "search") || field || isSensitiveField(snapNode(c))) return false;
    field = c;
  }
  if (!field) return false;
  // Decided by how the form is built, never by wording the page chooses to show.
  if (field.type === "search" || form.getAttribute("role") === "search" || form.closest('[role="search"]')) return true;
  return /^(q|query|search|s|k|keyword|keywords|term|search_query)$/i.test(field.name);
}

function describe(el: Element): ProbeResult {
  const r = el.getBoundingClientRect();
  const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1));
  const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1));
  const tag = el.tagName.toLowerCase();
  const redacted = isSensitiveField(snapNode(el));
  return {
    x,
    y,
    name: redacted && tag !== "input" ? "" : nameOf(el),
    role: roleOf(el),
    tag,
    // Outside a form even a plain menu button reports type=submit. Only a
    // form owner (including form="id") gives it native submit behavior.
    ...(el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? { type: el instanceof HTMLButtonElement && !el.form && !el.hasAttribute("type") ? "button" : el.type.toLowerCase() } : {}),
    ...(el instanceof HTMLAnchorElement ? { href: el.href.slice(0, 200) } : {}),
    ...(redacted ? { redacted: true } : {}),
    // :disabled also covers controls inside a disabled <fieldset> (QA 2026-10-29).
    ...(el.matches(":disabled") || el.getAttribute("aria-disabled") === "true" ? { disabled: true } : {}),
    ...((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.readOnly ? { readonly: true } : {}),
    // .form also covers a control tied to a form elsewhere by its form= attribute.
    ...(formOf(el) ? { inForm: true } : {}),
    ...(formOf(el) && isSearchForm(formOf(el)!) ? { search: true } : {}),
  };
}

function formOf(el: Element): HTMLFormElement | null {
  const own = (el as HTMLInputElement).form;
  if (own instanceof HTMLFormElement) return own;
  // A button inside a web component can still belong to a form around the component.
  for (let at: Element | null = el; at; ) {
    const form = at.closest("form");
    if (form) return form;
    const root = at.getRootNode();
    at = root instanceof ShadowRoot ? root.host : null;
  }
  return null;
}

function fire(el: Element, type: string, init: MouseEventInit & { x?: number; y?: number } = {}): boolean {
  const { x, y, ...rest } = init;
  const props = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, ...rest };
  // Menus often check pointerType and isPrimary before opening.
  const ev = type.startsWith("pointer") && typeof PointerEvent === "function"
    ? new PointerEvent(type, { ...props, pointerType: "mouse", pointerId: 1, isPrimary: true })
    : new MouseEvent(type, props);
  return el.dispatchEvent(ev);
}

function fireInput(el: Element, data?: string): void {
  el.dispatchEvent(typeof InputEvent === "function"
    ? new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: data ?? null })
    : new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setValue(el: Element, value: string): boolean {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    fireInput(el, value);
    return true;
  }
  return false;
}

/**
 * Text into an editable region the way typing puts it there: through the
 * browser's own editing command at the caret, so a structured editor (mail
 * composers, document and chat editors) keeps its paragraphs and its own
 * record of the text. Replacing textContent wipes both.
 */
function editInto(el: HTMLElement, text: string, replace: boolean): boolean {
  const doc = el.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  el.focus({ preventScroll: true });
  const before = el.textContent ?? "";
  if (sel) {
    const range = doc.createRange();
    if (replace) range.selectNodeContents(el);
    else {
      let last: Node = el;
      while (last.lastChild) last = last.lastChild;
      if (last === el) {
        range.selectNodeContents(el);
        range.collapse(false);
      } else if (last.nodeType === 3) {
        range.setStart(last, (last.textContent ?? "").length);
        range.collapse(true);
      } else if (/^(BR|IMG|HR)$/.test((last as Element).tagName ?? "")) {
        // An empty paragraph holds only a line break: type in front of it, inside the paragraph.
        range.setStartBefore(last);
        range.collapse(true);
      } else {
        range.selectNodeContents(last);
        range.collapse(false);
      }
    }
    sel.removeAllRanges();
    sel.addRange(range);
    let done = false;
    try {
      done = text === "" ? doc.execCommand("delete") : doc.execCommand("insertText", false, text);
    } catch {
      done = false;
    }
    if (done && (el.textContent ?? "") !== before) return true;
    if (done && replace && text === before) return true;
  }
  el.textContent = (replace ? "" : before) + text;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return true;
}

/** Sites that watch the keyboard (suggestion lists, live validation) hear a key go down and up around the text. */
function withKeys<T>(el: Element, text: string, run: () => T): T {
  const init: KeyboardEventInit = { key: text.slice(-1) || "Unidentified", bubbles: true, cancelable: true, composed: true };
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  const out = run();
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  return out;
}

/** Moves the pointer onto an element as far as events can: menus and cards that react to hover open. */
function hoverOn(el: Element, p: { x: number; y: number }): void {
  const chain: Element[] = [];
  for (let n: Element | null = el; n; n = n.parentElement) chain.unshift(n);
  fire(el, "pointerover", p);
  fire(el, "mouseover", p);
  // Enter events do not bubble: each element the pointer is now inside gets its own.
  for (const n of chain) {
    fire(n, "pointerenter", { ...p, bubbles: false, cancelable: false });
    fire(n, "mouseenter", { ...p, bubbles: false, cancelable: false });
  }
  fire(el, "pointermove", p);
  fire(el, "mousemove", p);
}

const SCROLLS = /^(auto|scroll|overlay)$/;

/** The nearest box around `el` (itself included) that scrolls on this axis. */
function scrollBox(el: Element | null, horizontal: boolean): Element | null {
  for (let n = el; n && n !== n.ownerDocument.body && n !== n.ownerDocument.documentElement; n = n.parentElement) {
    if (horizontal ? n.scrollWidth <= n.clientWidth + 4 : n.scrollHeight <= n.clientHeight + 4) continue;
    const cs = getComputedStyle(n);
    if (SCROLLS.test(horizontal ? cs.overflowX : cs.overflowY)) return n;
  }
  return null;
}

/** When the document itself does not scroll (app layouts): the biggest pane on screen that does. */
function mainPane(doc: Document, win: Window, horizontal: boolean): Element | null {
  let best: Element | null = null;
  let bestArea = 0;
  const all = doc.body ? doc.body.getElementsByTagName("*") : [];
  for (let i = 0; i < all.length && i < 6000; i++) {
    const n = all[i]!;
    if (horizontal ? n.scrollWidth <= n.clientWidth + 40 || n.clientWidth < 100 : n.scrollHeight <= n.clientHeight + 40 || n.clientHeight < 100) continue;
    if (scrollBox(n, horizontal) !== n) continue;
    const r = n.getBoundingClientRect();
    const area = Math.max(0, Math.min(r.right, win.innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0));
    if (area > bestArea) {
      best = n;
      bestArea = area;
    }
  }
  return best;
}

function typeable(el: Element): boolean {
  if (el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable) return true;
  return el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has((el.type || "").toLowerCase());
}

const KEY_CODES: Record<string, string> = { Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace", Delete: "Delete", " ": "Space" };

export function taskDomPage(refs: Map<string, Element>, win: Window): TaskPage {
  const doc = win.document;
  const find = (target: Target | "focused"): Element | null => {
    if (target === "focused") {
      let active = doc.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active && active !== doc.body ? active : null;
    }
    if ("ref" in target) {
      const el = refs.get(target.ref);
      return el && el.isConnected ? el : null;
    }
    let hit = doc.elementFromPoint(target.x, target.y);
    for (let inner = hit?.shadowRoot?.elementFromPoint(target.x, target.y); inner && inner !== hit; inner = hit.shadowRoot?.elementFromPoint(target.x, target.y)) hit = inner;
    return hit ? interactive(hit) : null;
  };
  const point = (target: Target, el: Element): { x: number; y: number } => {
    if ("ref" in target) {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return { x: target.x, y: target.y };
  };
  return {
    probe(target) {
      const el = find(target);
      return el ? describe(el) : null;
    },
    click(target, kind) {
      const el = find(target);
      if (!el) return false;
      (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "nearest" });
      const p = point(target, el);
      const common = { x: p.x, y: p.y };
      // A real pointer arrives before it presses; menus that open on hover need that.
      hoverOn(el, common);
      if (kind === "right_click") {
        fire(el, "pointerdown", { ...common, button: 2, buttons: 2 });
        fire(el, "mousedown", { ...common, button: 2, buttons: 2 });
        fire(el, "pointerup", { ...common, button: 2 });
        fire(el, "mouseup", { ...common, button: 2 });
        fire(el, "contextmenu", { ...common, button: 2 });
        return true;
      }
      // Canceling pointerdown suppresses compatibility mouse events. A menu
      // may have moved focus to its items already. Don't take it back.
      const mouse = fire(el, "pointerdown", { ...common, button: 0, buttons: 1 });
      if (mouse && fire(el, "mousedown", { ...common, button: 0, buttons: 1 }) && el instanceof HTMLElement) {
        el.focus({ preventScroll: true });
      }
      fire(el, "pointerup", { ...common, button: 0 });
      if (mouse) fire(el, "mouseup", { ...common, button: 0 });
      // HTMLElement.click() runs the element's activation behavior (links,
      // submit buttons, checkboxes), which a synthetic click event alone does not.
      // Keep ordinary external links in the tab Scout can observe. Preserve
      // site click handlers, including preventDefault and SPA routing.
      if (el instanceof HTMLAnchorElement && el.target.toLowerCase() === "_blank" &&
          /^https?:$/.test(el.protocol) && !el.hasAttribute("download")) {
        const target = el.target;
        el.target = "_self";
        try { el.click(); } finally { if (el.target === "_self") el.target = target; }
      } else if (el instanceof HTMLElement) el.click();
      else fire(el, "click", common);
      if (kind === "double_click") {
        fire(el, "mousedown", { ...common, button: 0, buttons: 1, detail: 2 });
        fire(el, "mouseup", { ...common, button: 0, detail: 2 });
        fire(el, "click", { ...common, detail: 2 });
        fire(el, "dblclick", { ...common, detail: 2 });
      }
      return true;
    },
    hover(target) {
      const el = find(target);
      if (!el) return false;
      (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "nearest" });
      hoverOn(el, point(target, el));
      return true;
    },
    back() {
      if (win.history.length <= 1) return false;
      win.history.back();
      return true;
    },
    type(target, text) {
      const el = target ? find(target) : find("focused");
      if (!el || !typeable(el)) return false;
      (el as HTMLElement).focus?.({ preventScroll: true });
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return withKeys(el, text, () => setValue(el, el.value + text));
      return withKeys(el, text, () => editInto(el as HTMLElement, text, false));
    },
    fill(target, value) {
      let el = find(target);
      if (!el) return false;
      // A label standing in for a hidden radio or checkbox, and for nothing else:
      // a label never leads Scout into the field it names (a password, say).
      if (el instanceof HTMLLabelElement) {
        const control = el.control;
        if (!(control instanceof HTMLInputElement) || (control.type !== "checkbox" && control.type !== "radio") || control.disabled) return false;
        el = control;
      }
      if (el instanceof HTMLSelectElement) {
        const opts = Array.from(el.options).filter((o) => !o.matches(":disabled"));
        const pick = (want: string): HTMLOptionElement | undefined => opts[matchOption(opts.map((o) => ({ label: o.label, value: o.value })), want)];
        let hits = [pick(value)];
        // Several choices in a list that takes several: "Cheese, Olives".
        if (!hits[0] && el.multiple) hits = value.split(/\s*[,;]\s*/).filter(Boolean).map(pick);
        if (!hits.length || hits.some((h) => !h)) return optionHelp(opts, value);
        if (el.multiple) for (const o of Array.from(el.options)) o.selected = hits.includes(o);
        else el.selectedIndex = hits[0]!.index;
        fireInput(el);
        return { chose: hits.map((h) => h!.label.trim()).join(", ") };
      }
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
        const on = /^(true|yes|on|1|checked)$/i.test(value.trim());
        if (el.checked !== on) el.click();
        return true;
      }
      if (el instanceof HTMLInputElement && (typeable(el) || VALUE_INPUT_TYPES.has(el.type))) {
        // Date, time and number fields drop a value in the wrong format without a word.
        const input = el;
        const v = fieldValue(input.type.toLowerCase(), value);
        if (!v.ok) return v.message;
        input.focus({ preventScroll: true });
        withKeys(input, v.value, () => setValue(input, v.value));
        if (v.value !== "" && input.value === "") return "The field did not accept " + JSON.stringify(value.slice(0, 40)) + ". Check the format it expects.";
        return true;
      }
      if (!typeable(el)) return false;
      const field = el;
      (field as HTMLElement).focus?.({ preventScroll: true });
      if (field instanceof HTMLTextAreaElement) return withKeys(field, value, () => setValue(field, value));
      return withKeys(field, value, () => editInto(field as HTMLElement, value, true));
    },
    key(target, key, modifiers) {
      const el = target ? find(target) : (find("focused") ?? doc.body);
      if (!el) return false;
      const init: KeyboardEventInit = {
        key,
        code: KEY_CODES[key] ?? (key.length === 1 ? "Key" + key.toUpperCase() : key),
        bubbles: true,
        cancelable: true,
        composed: true,
        shiftKey: modifiers.includes("shift"),
        ctrlKey: modifiers.includes("control"),
        altKey: modifiers.includes("alt"),
        metaKey: modifiers.includes("meta"),
      };
      const down = el.dispatchEvent(new KeyboardEvent("keydown", init));
      if (down && key.length === 1 && typeable(el) && !modifiers.includes("control") && !modifiers.includes("meta")) {
        el.dispatchEvent(new KeyboardEvent("keypress", init));
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) setValue(el, el.value + key);
      } else if (down && key === "Enter") {
        // Enter in a form field submits the form, as the browser would.
        const form = el instanceof HTMLInputElement ? el.form : null;
        // requestSubmit returns void, even when validation or a client-side
        // search handler cancels submission. Never follow it with submit().
        if (form) HTMLFormElement.prototype.requestSubmit.call(form);
        else if (el instanceof HTMLElement && (el.tagName === "BUTTON" || el.tagName === "A")) el.click();
      } else if (down && key === " " && el instanceof HTMLElement && (el.tagName === "BUTTON" || el.getAttribute("role") === "button" || el.getAttribute("role") === "checkbox")) {
        el.click();
      } else if (down && key === "Backspace" && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        // Synthetic key events have no default action: emulate the ones a task needs.
        setValue(el, el.value.slice(0, -1));
      } else if (down && key === "Tab") {
        const focusables = Array.from(doc.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,[tabindex]:not([tabindex='-1'])")).filter(
          (f) => !(f as HTMLButtonElement).disabled && f.getClientRects().length > 0,
        );
        const i = focusables.indexOf(el as HTMLElement);
        const next = modifiers.includes("shift") ? (i - 1 + focusables.length) % Math.max(1, focusables.length) : (i + 1) % Math.max(1, focusables.length);
        focusables[next]?.focus();
      }
      el.dispatchEvent(new KeyboardEvent("keyup", init));
      return true;
    },
    scroll(direction: ScrollDirection, amount, target) {
      const horizontal = direction === "left" || direction === "right";
      // True when the view moved. Instant, so the check is not fooled by smooth scrolling.
      const move = (box: Element | null): boolean => {
        const at = (): [number, number] => (box ? [box.scrollLeft, box.scrollTop] : [win.scrollX, win.scrollY]);
        const [x0, y0] = at();
        const stepY = amount ?? win.innerHeight * 0.8;
        const stepX = amount ?? win.innerWidth * 0.8;
        const to: ScrollToOptions =
          direction === "top" ? { top: 0 }
          : direction === "bottom" ? { top: box ? box.scrollHeight : doc.documentElement.scrollHeight }
          : direction === "down" ? { top: y0 + stepY }
          : direction === "up" ? { top: y0 - stepY }
          : direction === "right" ? { left: x0 + stepX }
          : { left: x0 - stepX };
        (box ?? win).scrollTo({ ...to, behavior: "instant" });
        const [x1, y1] = at();
        return Math.abs(x1 - x0) >= 1 || Math.abs(y1 - y0) >= 1;
      };
      const stuck = "Nothing moved: this is already as far " + (direction === "top" || direction === "bottom" ? "as the " + direction : direction) + " as it scrolls.";
      if (target) {
        const el = find(target);
        if (!el) return false;
        // The target names a spot inside a scrolling area; the area is what moves.
        return move(scrollBox(el, horizontal)) || stuck;
      }
      if (move(null)) return true;
      // App layouts keep the document still and scroll a pane inside it.
      const pane = mainPane(doc, win, horizontal);
      return (pane !== null && move(pane)) || stuck;
    },
    scrollTo(target) {
      const el = find(target);
      if (!el) return false;
      (el as HTMLElement).scrollIntoView?.({ block: "center", inline: "nearest" });
      return true;
    },
    drag(from, to) {
      const el = find(from);
      if (!el) return false;
      const a = point(from, el);
      const dest = find(to);
      const b = "ref" in to ? (dest ? point(to, dest) : null) : { x: to.x, y: to.y };
      if (!b) return false;
      const over = doc.elementFromPoint(b.x, b.y) ?? doc.body;
      fire(el, "pointerdown", { x: a.x, y: a.y, button: 0, buttons: 1 });
      fire(el, "mousedown", { x: a.x, y: a.y, button: 0, buttons: 1 });
      el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: a.x, clientY: a.y }));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      for (const p of [mid, b]) {
        fire(over, "pointermove", { x: p.x, y: p.y, buttons: 1 });
        fire(over, "mousemove", { x: p.x, y: p.y, buttons: 1 });
        over.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y }));
      }
      over.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: b.x, clientY: b.y }));
      el.dispatchEvent(new DragEvent("dragend", { bubbles: true, clientX: b.x, clientY: b.y }));
      fire(over, "pointerup", { x: b.x, y: b.y, button: 0 });
      fire(over, "mouseup", { x: b.x, y: b.y, button: 0 });
      return true;
    },
  };
}
