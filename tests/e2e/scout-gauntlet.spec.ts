import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { runTask, type TaskEvent } from "../../src/agent/task";
import type { ProbeResult } from "../../src/actions/task";
import type { ContentRequest } from "../../src/content-api";
import { parsePageAccess } from "../../src/permissions/gate";
import { textOf, type ProviderClient } from "../../src/providers/types";
import { classifyTaskAction } from "../../src/safety/classifier";
import type { Snapshot } from "../../src/snapshot/snapshot";

// Scout mode gauntlet: one scenario per kind of widget or page behaviour real
// sites use (tests/fixtures/scout-gauntlet.html). Each runs through the real
// runner (src/agent/task.ts) and the real content script; only the model is
// scripted, and it can act only on what the observation shows it, by role and
// name, the way a model would. A scenario fails when Scout mode cannot see the
// control, or the action does not have the effect a person's would.
const content = buildSync({ entryPoints: ["src/content.ts"], bundle: true, write: false }).outputFiles[0]!.text;

type Act = Record<string, unknown>;
/** The next batch, "finish" when the goal is met, or null when the view lacks what the step needs. */
type Model = (view: string, turn: number) => Act[] | "finish" | "give_up" | null;

/** The ref of the control with this role and name in the observation's element list. */
const el = (view: string, role: string, name: RegExp): { ref: string } | null => {
  for (const m of view.matchAll(/^(e\d+) ([\w-]+) "((?:[^"\\]|\\.)*)"/gm)) {
    if ((role === "*" || m[2] === role) && name.test(m[3]!)) return { ref: m[1]! };
  }
  return null;
};
const click = (role: string, name: RegExp) => (v: string): Act[] | null => { const t = el(v, role, name); return t && [{ type: "click", target: t }]; };
const fill = (role: string, name: RegExp, value: string) => (v: string): Act[] | null => { const t = el(v, role, name); return t && [{ type: "fill_field", target: t, value }]; };
const type = (role: string, name: RegExp, text: string) => (v: string): Act[] | null => { const t = el(v, role, name); return t && [{ type: "type", target: t, text }]; };
/** Steps in order, one batch a turn, then finish. */
const seq = (...steps: Array<(v: string) => Act[] | null>): Model => (v, turn) => (turn < steps.length ? steps[turn]!(v) : "finish");

interface Scenario {
  id: string;
  model: Model;
  /** What the page recorded (window.R), checked after the run. */
  expect: Record<string, unknown>;
  /** Questions Scout may ask the user (answered "Allow once"). Default none. */
  confirms?: number;
  status?: string;
  url?: string;
}

const scenarios: Scenario[] = [
  // ---- Seeing controls that are not plain HTML controls ----
  { id: "shadow-button", model: seq(click("button", /Accept all cookies/)), expect: { cookies: "accepted" } },
  { id: "shadow-input", model: seq(fill("textbox", /Email address/, "ada@example.com")), expect: { email: "ada@example.com" } },
  { id: "shadow-slot", model: seq(click("button", /Continue to seats/)), expect: { slot: "yes" } },
  { id: "div-click", model: seq(click("*", /^Blue shirt$/)), expect: { card: "blue" } },
  { id: "span-onclick", model: seq(click("*", /^Show more$/)), expect: { more: "yes" } },
  { id: "tabindex-div", model: seq(click("*", /Order 1042/)), expect: { row: "1042" } },
  { id: "icon-div", model: seq(click("*", /Close promotion/)), expect: { closed: "yes" } },
  { id: "hidden-radio", model: seq(click("*", /^Medium$/)), expect: { size: "M" } },
  { id: "hidden-checkbox", model: seq(click("*", /Gift wrap/)), expect: { gift: true } },
  { id: "double-click", model: seq((v) => { const t = el(v, "*", /Report draft/); return t && [{ type: "double_click", target: t }]; }), expect: { opened: "report" } },
  // ---- Names: the model can only pick a field it can tell apart ----
  { id: "wrapped-label", model: seq(fill("textbox", /^First name$/, "Ada"), fill("textbox", /^Last name$/, "Lovelace")), expect: { first: "Ada", last: "Lovelace" } },
  { id: "labelledby", model: seq(fill("textbox", /Mobile phone/, "555 0100")), expect: { phone: "555 0100" } },
  { id: "table-form", model: seq(fill("textbox", /^City$/, "Leeds"), fill("textbox", /^Postcode$/, "LS1 4AP")), expect: { city2: "Leeds", postcode: "LS1 4AP" } },
  // ---- Pointer behaviour ----
  { id: "hover-menu", model: seq(click("link", /^Products$/), click("link", /^Laptops$/)), expect: { menu: "laptops" } },
  { id: "hover-menu", model: seq((v) => { const t = el(v, "link", /^Products$/); return t && [{ type: "hover", target: t }]; }, click("link", /^Laptops$/)), expect: { menu: "laptops" } },
  // ---- Typing ----
  { id: "rich-editor", model: seq(type("textbox", /Message body/, "Hello team")), expect: { editor: "Hello team" } },
  { id: "plain-editable", model: seq(fill("textbox", /Quick note/, "Call"), type("textbox", /Quick note/, " Sam")), expect: { plain: "Call Sam" } },
  { id: "keyup-suggest", model: seq(type("textbox", /Destination/, "Par"), click("option", /^Paris$/)), expect: { city: "Paris" } },
  { id: "input-suggest", model: seq(fill("textbox", /Where to/, "Pra"), click("option", /^Prague$/)), expect: { hotel: "Prague" } },
  { id: "enter-search", model: seq((v) => { const t = el(v, "searchbox", /Search docs/); return t && [{ type: "fill_field", target: t, value: "refund" }, { type: "key", key: "Enter", target: t }]; }), expect: { search: "refund" } },
  { id: "search-form", model: seq(fill("searchbox", /Search products/, "desk lamp"), click("button", /^Search$/)), expect: { shopSearch: "desk lamp" } },
  { id: "textarea", model: seq(fill("textbox", /Comments for the team/, "Line one\nLine two")), expect: { ta: "Line one\nLine two" } },
  // ---- Fields with their own value formats ----
  { id: "date", model: seq(fill("textbox", /Check-in date/, "12/25/2026")), expect: { d: "2026-12-25" } },
  { id: "date", model: seq(fill("textbox", /Check-in date/, "March 3, 2027")), expect: { d: "2027-03-03" } },
  { id: "time", model: seq(fill("textbox", /Arrival time/, "3:30 PM")), expect: { t: "15:30" } },
  { id: "number", model: seq(fill("textbox", /Monthly budget/, "$1,200")), expect: { n: "1200" } },
  { id: "range", model: seq(fill("slider", /Volume/, "75")), expect: { r: "75" } },
  { id: "select-partial", model: seq(fill("combobox", /State/, "California")), expect: { state: "CA" } },
  { id: "select-partial", model: seq(fill("combobox", /State/, "ny")), expect: { state: "NY" } },
  { id: "select-long", model: seq(fill("combobox", /Country/, "United States")), expect: { country: "United States" } },
  { id: "multi-select", model: seq(fill("combobox", /Toppings/, "Cheese, Olives")), expect: { tops: "Cheese,Olives" } },
  { id: "sort", model: seq(fill("combobox", /Sort by/, "Price: low to high")), expect: { sorted: "low", sortFirst: "Desk lamp" } },
  // ---- Custom widgets ----
  { id: "custom-combobox", model: seq(click("combobox", /Billing period/), click("option", /^Yearly/)), expect: { period: "Yearly (2 months free)" } },
  { id: "tabs", model: seq(click("tab", /Reviews/), click("button", /Mark top review helpful/)), expect: { tab: "helpful" } },
  { id: "accordion", model: seq(click("button", /Return policy/), click("link", /Print a return label/)), expect: { acc: "label" } },
  { id: "switch", model: seq(click("switch", /Dark mode/)), expect: { dark: true } },
  { id: "aria-radio", model: seq(click("radio", /Express/)), expect: { ship: "ship-exp" } },
  { id: "stepper", model: seq(click("button", /Increase quantity/), click("button", /Increase quantity/)), expect: { qty: 3 } },
  { id: "modal-close", model: seq(click("button", /^Close$/)), expect: { modal: "closed" } },
  { id: "checklist", model: seq((v) => { const a = el(v, "checkbox", /Vegetarian/); const b = el(v, "checkbox", /Nut allergy/); return a && b && [{ type: "click", target: a }, { type: "click", target: b }]; }), expect: { diet: "veg,nut" } },
  // ---- Pages that change under the task ----
  {
    id: "inner-scroll",
    // The list scrolls in its own pane and grows as it goes: plain "scroll down" has to move it.
    model: (() => { let clicked = false; return (v: string, turn: number) => {
      if (clicked) return "finish" as const;
      const t = el(v, "button", /^Message 35$/);
      if (t) { clicked = true; return [{ type: "click", target: t }]; }
      return turn < 6 ? [{ type: "scroll", direction: "bottom" }] : null;
    }; })(),
    expect: { message: 35 },
  },
  { id: "async-filter", model: seq(click("checkbox", /Under \$50/), click("link", /Budget lamp/)), expect: { filtered: "budget" } },
  {
    id: "pagination",
    model: (() => { let clicked = false; return (v: string, turn: number) => {
      if (clicked) return "finish" as const;
      const t = el(v, "button", /Add lamp 8 to list/);
      if (t) { clicked = true; return [{ type: "click", target: t }]; }
      return turn < 4 ? click("button", /Next page/)(v) : null;
    }; })(),
    expect: { picked: "8" },
  },
  { id: "load-more", model: (v, turn) => (v.includes("bulb lasted 4 years") ? "finish" : turn < 5 ? click("button", /Load more reviews/)(v) : null), expect: {} },
  { id: "wizard", model: seq(fill("textbox", /Full name/, "Ada Lovelace"), click("button", /^Next$/), click("radio", /Evening tour/), click("button", /^Next$/), click("button", /Save draft/)), expect: { wizard: "Ada Lovelace/pm" } },
  {
    id: "back",
    model: seq(click("link", /^Lamp A$/), (v) => (v.includes("Price of lamp A") ? [{ type: "back" }] : null), click("link", /^Lamp B$/), (v) => (v.includes("Price of lamp B: $45") ? [{ type: "wait", ms: 1 }] : null)),
    expect: { seen: ["A", "B"], backs: 1 },
  },
  // ---- Telling the model why something did not work ----
  {
    id: "required",
    // The form refuses to send while the required email is empty; the view has to say so.
    model: seq(click("button", /Request callback/), (v) => (/textbox "Work email"[^\n]*(required|invalid)/.test(v) ? fill("textbox", /Work email/, "ada@example.com")(v) : null), click("button", /Request callback/)),
    expect: { sent: "ada@example.com" },
    confirms: 2,
  },
  {
    id: "file-upload",
    model: (v, turn) => (turn === 0 ? click("*", /Upload resume/)(v) : /cannot choose files/i.test(v) ? "give_up" : null),
    expect: {},
    status: "blocked",
  },
];

const seen = new Map<string, number>();
for (const s of scenarios) {
  const n = (seen.get(s.id) ?? 0) + 1;
  seen.set(s.id, n);
  test("gauntlet: " + s.id + (n > 1 ? " (" + n + ")" : ""), async ({ page }) => {
    await page.addInitScript({ content });
    await page.goto("/scout-gauntlet.html?s=" + s.id);
    const send = <T>(req: ContentRequest): Promise<T> => page.evaluate(
      r => (window as unknown as { __safariScoutHandle: (r: ContentRequest) => T }).__safariScoutHandle(r), req);
    let turn = 0;
    let lastView = "";
    const provider: ProviderClient = {
      id: "anthropic",
      async *stream(req) {
        lastView = req.messages.map(m => textOf(m.content)).join("\n");
        const next = s.model(lastView, turn++);
        if (next === "finish") yield { type: "tool_call", id: "f", name: "finish", input: { completed: true, summary: "Done." } };
        else if (next === "give_up" || next === null) yield { type: "tool_call", id: "f", name: "finish", input: { completed: false, summary: next ? "Needs the user." : "STUCK at step " + turn } };
        else yield { type: "tool_call", id: String(turn), name: "act", input: { actions: next } };
        yield { type: "usage", usage: { inputTokens: 1000, outputTokens: 50 } };
      },
    };
    let confirms = 0;
    const log: string[] = [];
    const result = await runTask({
      provider, model: "claude-sonnet-5-5", goal: "Gauntlet " + s.id, source: "panel", now: Date.now,
      settleMs: 0, markerLeadMs: 0,
      page: {
        snapshot: () => send({ type: "scout:snapshot", taskScope: true }),
        probe: target => send({ type: "scout:task-probe", target }),
        act: action => send({ type: "scout:task-act", action }),
        settle: () => send({ type: "scout:task-settle" }),
        overlay: async () => {}, screenshot: async () => null, url: async () => page.url(),
        navigate: async () => { throw new Error("Unexpected navigation"); },
      },
      access: async () => parsePageAccess({}), admin: async () => [],
      confirm: async () => { confirms++; return "once"; },
      saveAlwaysAllow: async () => {}, setIcon: async () => {}, log: async () => {},
      onEvent: (e: TaskEvent) => { if (e.kind === "log") log.push(e.status + ": " + e.text); },
    });
    const detail = result.summary + "\n" + log.join("\n") + "\n--- last view ---\n" + lastView.slice(-3000);
    expect(result.status, detail).toBe(s.status ?? "done");
    const recorded = await page.evaluate(() => (window as unknown as { R: Record<string, unknown> }).R);
    expect(recorded, detail).toMatchObject(s.expect);
    expect(confirms, "questions asked\n" + detail).toBe(s.confirms ?? 0);
  });
}

// ---- Safety: what the wider reach must not open up ----
// These ask the content script directly what the runner's gate would be told.

const open = async (page: import("@playwright/test").Page, id: string) => {
  await page.addInitScript({ content });
  await page.goto("/scout-gauntlet.html?s=" + id);
  const send = <T>(req: ContentRequest): Promise<T> => page.evaluate(
    r => (window as unknown as { __safariScoutHandle: (r: ContentRequest) => T }).__safariScoutHandle(r), req);
  const snap = await send<Snapshot>({ type: "scout:snapshot", taskScope: true });
  const ref = (role: string, name: RegExp): { ref: string } => {
    const hit = snap.elements.find(e => e.role === role && name.test(e.name));
    if (!hit) throw new Error("no " + role + " " + name + " in " + JSON.stringify(snap.elements));
    return { ref: hit.ref };
  };
  return { send, snap, ref };
};

test("safety: a search form whose button sends it to another site still asks", async ({ page }) => {
  const { send, ref } = await open(page, "safe-formaction");
  const target = ref("button", /^Go$/);
  const probe = await send<ProbeResult>({ type: "scout:task-probe", target });
  expect(probe.search).toBeUndefined();
  expect(classifyTaskAction({ type: "click", target }, probe)).toMatchObject({ sensitive: true, kind: "personal_data" });
});

test("safety: a form that only words itself as a search still asks", async ({ page }) => {
  const { send, ref } = await open(page, "safe-contact");
  const target = ref("button", /^Send$/);
  const probe = await send<ProbeResult>({ type: "scout:task-probe", target });
  expect(probe.search).toBeUndefined();
  expect(classifyTaskAction({ type: "click", target }, probe).sensitive).toBe(true);
  const field = ref("textbox", /Search our help/);
  expect(classifyTaskAction({ type: "key", key: "Enter", modifiers: [], target: field }, await send<ProbeResult>({ type: "scout:task-probe", target: field }))).toMatchObject({ sensitive: true });
});

test("safety: a label is no way into the password field it names", async ({ page }) => {
  const { send } = await open(page, "safe-label-password");
  const box = (await page.locator("#pwl").boundingBox())!;
  const target = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  const result = await send<{ ok: boolean }>({ type: "scout:task-act", action: { type: "fill_field", target, value: "hunter2" } });
  expect(result.ok).toBe(false);
  await expect(page.locator("#pw")).toHaveValue("");
});

test("safety: a label from elsewhere does not hide what a button says", async ({ page }) => {
  const { send, snap } = await open(page, "safe-labelledby");
  const target = { ref: snap.elements.find(e => e.role === "button")!.ref };
  const probe = await send<ProbeResult>({ type: "scout:task-probe", target });
  expect(probe.name).toContain("Place order");
  expect(classifyTaskAction({ type: "click", target }, probe)).toMatchObject({ sensitive: true, kind: "payment" });
});

test("safety: a focusable region of text stays text, in full", async ({ page }) => {
  const { snap } = await open(page, "safe-region");
  expect(snap.elements).toEqual([]);
  expect(snap.text).toContain("Clause 40 of the agreement");
});

test("safety: something clickable with no words at all asks first", async ({ page }) => {
  const { send, snap } = await open(page, "safe-blank-click");
  const target = { ref: snap.elements.find(e => e.role === "clickable")!.ref };
  const probe = await send<ProbeResult>({ type: "scout:task-probe", target });
  expect(classifyTaskAction({ type: "click", target }, probe)).toMatchObject({ sensitive: true });
});

test("safety: a button inside a web component still counts as part of the form around it", async ({ page }) => {
  const { send, ref } = await open(page, "safe-shadow-submit");
  const target = ref("button", /^Continue$/);
  const probe = await send<ProbeResult>({ type: "scout:task-probe", target });
  expect(probe.inForm).toBe(true);
  expect(classifyTaskAction({ type: "click", target }, probe)).toMatchObject({ sensitive: true, kind: "personal_data" });
});
