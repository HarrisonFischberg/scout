// Scout mode on the widgets real sites use (2026-12): field formats, dropdown
// matching, things a page makes clickable without markup, hidden styled
// radios, hover and back, and the site search box that no longer needs a
// question. The browser side is in tests/e2e/scout-gauntlet.spec.ts.
import { describe, expect, it } from "vitest";
import { performTaskAction, type ProbeResult, type TaskPage } from "../../src/actions/task";
import { fieldValue, matchOption, optionHelp, parseDate, parseTime } from "../../src/actions/values";
import { describeAction, parseTaskAction, targetOf } from "../../src/actions/vocabulary";
import { AdaptiveContext } from "../../src/agent/context";
import { runTask, type TaskDeps } from "../../src/agent/task";
import { parsePageAccess } from "../../src/permissions/gate";
import type { ProviderClient, StreamEvent } from "../../src/providers";
import { classifyTaskAction } from "../../src/safety/classifier";
import { buildSnapshot, type SnapNode, type Snapshot } from "../../src/snapshot/snapshot";

describe("field values", () => {
  it("reads the ways people write a date", () => {
    for (const text of ["2026-12-25", "12/25/2026", "12/25/26", "December 25, 2026", "Dec 25 2026", "25 December 2026", "Fri, Dec 25, 2026", "25.12.2026", "2026/12/25"]) {
      expect(parseDate(text), text).toBe("2026-12-25");
    }
    // Month first unless the first number cannot be a month.
    expect(parseDate("3/4/2027")).toBe("2027-03-04");
    expect(parseDate("13/4/2027")).toBe("2027-04-13");
  });

  it("refuses dates that do not exist or are not dates", () => {
    for (const text of ["2/30/2026", "tomorrow", "13/13/2026", "", "2026"]) expect(parseDate(text), text).toBeNull();
  });

  it("reads 12-hour and 24-hour times", () => {
    expect(parseTime("3:30 PM")).toBe("15:30");
    expect(parseTime("12:05 am")).toBe("00:05");
    expect(parseTime("12pm")).toBe("12:00");
    expect(parseTime("9 a.m.")).toBe("09:00");
    expect(parseTime("15:30")).toBe("15:30");
    expect(parseTime("07:05:59")).toBe("07:05");
    for (const text of ["25:00", "13 PM", "15", "noon"]) expect(parseTime(text), text).toBeNull();
  });

  it("converts a value to what the input type takes, and says how when it cannot", () => {
    expect(fieldValue("date", "March 3, 2027")).toEqual({ ok: true, value: "2027-03-03" });
    expect(fieldValue("time", "3pm")).toEqual({ ok: true, value: "15:00" });
    expect(fieldValue("datetime-local", "12/25/2026 3:30 PM")).toEqual({ ok: true, value: "2026-12-25T15:30" });
    expect(fieldValue("datetime-local", "2026-12-25T09:00")).toEqual({ ok: true, value: "2026-12-25T09:00" });
    expect(fieldValue("month", "March 2027")).toEqual({ ok: true, value: "2027-03" });
    expect(fieldValue("number", "$1,200")).toEqual({ ok: true, value: "1200" });
    expect(fieldValue("range", "75%")).toEqual({ ok: true, value: "75" });
    expect(fieldValue("date", "next Friday")).toMatchObject({ ok: false, message: expect.stringContaining("YYYY-MM-DD") });
    expect(fieldValue("number", "a lot")).toMatchObject({ ok: false });
    // A comma that is not a thousands separator could mean either; never guess an amount.
    expect(fieldValue("number", "12,50")).toMatchObject({ ok: false });
    expect(fieldValue("number", "1,234,567.5")).toEqual({ ok: true, value: "1234567.5" });
    // Plain text is never touched, and clearing a field always works.
    expect(fieldValue("text", " 12/25/2026 ")).toEqual({ ok: true, value: " 12/25/2026 " });
    expect(fieldValue("date", "")).toEqual({ ok: true, value: "" });
  });
});

describe("dropdown options", () => {
  const states = [{ label: "Choose", value: "" }, { label: "CA - California", value: "CA" }, { label: "NY - New York", value: "NY" }, { label: "New Mexico", value: "NM" }];
  it("finds the option a person means", () => {
    expect(matchOption(states, "NY - New York")).toBe(2);
    expect(matchOption(states, "ny")).toBe(2);
    expect(matchOption(states, "California")).toBe(1);
    expect(matchOption(states, "new mexico")).toBe(3);
    expect(matchOption(states, "New Mexico, USA")).toBe(3);
  });
  it("does not guess between several that fit, or pick one that does not", () => {
    expect(matchOption(states, "New")).toBe(-1);
    expect(matchOption(states, "Texas")).toBe(-1);
    expect(matchOption([{ label: "Small", value: "s" }, { label: "X-Small", value: "xs" }], "Small")).toBe(0);
    // Part of a word is not a match: no "Men" for "Women", no "X-Small" for "Small".
    expect(matchOption([{ label: "Men", value: "m" }, { label: "Kids", value: "k" }], "Women")).toBe(-1);
    expect(matchOption([{ label: "X-Small", value: "xs" }, { label: "Large", value: "l" }], "Small")).toBe(-1);
  });
  it("tells the model what it could have chosen", () => {
    const help = optionHelp(states, "York City");
    expect(help).toContain('"NY - New York"');
    expect(help).toContain("No single option matches");
  });
});

const text = (t: string): SnapNode => ({ tag: "#text", attrs: {}, text: t, children: [] });
const node = (tag: string, attrs: Record<string, string>, children: SnapNode[] = [], extra: Partial<SnapNode> = {}): SnapNode => ({ tag, attrs, children, ...extra });
const snap = (root: SnapNode): Snapshot => buildSnapshot(root, { url: "https://shop.test/", title: "Shop", taskScope: true });

describe("what Scout mode sees", () => {
  it("lists a thing the page makes clickable, once, with its words", () => {
    const s = snap(node("div", {}, [node("div", { class: "card" }, [text("Blue shirt"), node("span", {}, [text("$20")])], { clickable: true })]));
    expect(s.elements).toEqual([{ ref: "e1", tag: "div", role: "clickable", name: "Blue shirt $20" }]);
    expect(s.text).toBe("[e1 clickable: Blue shirt $20]");
  });

  it("offers the visible label of a hidden radio as the radio, with its state", () => {
    const s = snap(node("div", {}, [
      node("input", { type: "radio", name: "size", id: "m" }, [], { hidden: true }),
      node("label", { for: "m" }, [text("Medium")], { proxy: { role: "radio", checked: true } }),
    ]));
    expect(s.elements).toEqual([{ ref: "e1", tag: "label", role: "radio", name: "Medium", selected: true }]);
  });

  it("names a field by the label around it or the text before it, not its name attribute", () => {
    const s = snap(node("form", {}, [
      node("input", { name: "fld_17" }, [], { label: "First name" }),
      node("input", { name: "fld_18" }, [], { hint: "City" }),
      node("input", { name: "email", placeholder: "you@example.com" }, [], { hint: "ignored" }),
      node("select", {}, [], { hint: "Country" }),
    ]));
    expect(s.elements.map((e) => e.name)).toEqual(["First name", "City", "you@example.com", "Country"]);
  });

  it("calls a button that is a tab a tab, and keeps real links and buttons as they are", () => {
    const s = snap(node("div", {}, [
      node("button", { role: "tab", "aria-selected": "false" }, [text("Reviews")]),
      node("a", { href: "/x", role: "menuitem" }, [text("Orders")]),
      node("a", { href: "/y", role: "button" }, [text("Buy")]),
      node("button", { role: "presentation" }, [text("Plain")]),
    ]));
    expect(s.elements.map((e) => e.role)).toEqual(["tab", "menuitem", "link", "button"]);
  });

  it("keeps the extra widget roles out of coupon snapshots, whose refs must not shift", () => {
    const root = node("div", {}, [node("div", { role: "slider", "aria-label": "Max price" }), node("button", { role: "tab" }, [text("Apply")])]);
    expect(snap(root).elements.map((e) => e.role)).toEqual(["slider", "tab"]);
    expect(buildSnapshot(root, { url: "https://shop.test/", title: "Shop", couponScope: true }).elements.map((e) => e.role)).toEqual(["button"]);
  });

  it("tells the model a field is required, invalid, or of a type with its own format", () => {
    const ctx = new AdaptiveContext("book a room");
    const view = ctx.observation({
      url: "https://shop.test/", title: "Book", text: "", truncated: false,
      elements: [
        { ref: "e1", tag: "input", role: "textbox", name: "Check-in", type: "date", required: true },
        { ref: "e2", tag: "input", role: "textbox", name: "Email", type: "email", value: "ada@", invalid: "Please include a domain." },
        { ref: "e3", tag: "input", role: "textbox", name: "Name", type: "text" },
      ],
    }, null);
    expect(view).toContain('e1 textbox "Check-in" type=date required');
    expect(view).toContain('e2 textbox "Email" type=email value="ada@" invalid="Please include a domain."');
    expect(view).toContain('e3 textbox "Name"\n');
  });
});

describe("hover, back and files", () => {
  const probe: ProbeResult = { x: 1, y: 2, name: "Menu", role: "button", tag: "button" };
  const page = (over: Partial<TaskPage> = {}): TaskPage => ({
    probe: () => probe, click: () => true, type: () => true, fill: () => true, key: () => true, scroll: () => true, scrollTo: () => true, drag: () => true, ...over,
  });

  it("parses and describes the two new actions", () => {
    expect(parseTaskAction({ type: "hover", target: { ref: "e3" } })).toMatchObject({ ok: true, action: { type: "hover", target: { ref: "e3" } } });
    expect(parseTaskAction({ type: "hover" })).toMatchObject({ ok: false, reason: "bad_args" });
    expect(parseTaskAction({ type: "back", url: "https://evil.test" })).toEqual({ ok: true, action: { type: "back" }, preapproved: false });
    expect(targetOf({ type: "hover", target: { ref: "e3" } })).toEqual({ ref: "e3" });
    expect(describeAction({ type: "hover", target: { ref: "e3" } }, "Products")).toBe("point at “Products”");
    expect(describeAction({ type: "back" })).toBe("go back");
  });

  it("hovers through the page, and fails plainly on a page that cannot", () => {
    const seen: unknown[] = [];
    expect(performTaskAction(page({ hover: (t) => { seen.push(t); return true; } }), { type: "hover", target: { ref: "e1" } })).toMatchObject({ ok: true });
    expect(seen).toEqual([{ ref: "e1" }]);
    expect(performTaskAction(page(), { type: "hover", target: { ref: "e1" } })).toMatchObject({ ok: false, error: "failed" });
    expect(performTaskAction(page({ back: () => false }), { type: "back" })).toMatchObject({ ok: false, message: expect.stringContaining("no earlier page") });
  });

  it("never reports choosing a file: only a person can", () => {
    const file = page({ probe: () => ({ ...probe, tag: "input", type: "file", name: "Upload resume" }), click: () => { throw new Error("clicked"); }, fill: () => { throw new Error("filled"); } });
    expect(performTaskAction(file, { type: "click", target: { ref: "e1" } })).toMatchObject({ ok: false, error: "skipped", message: expect.stringContaining("cannot choose files") });
    expect(performTaskAction(file, { type: "fill_field", target: { ref: "e1" }, value: "cv.pdf" })).toMatchObject({ ok: false, error: "skipped" });
  });

  it("passes on why a field refused a value, and that a scroll moved nothing", () => {
    expect(performTaskAction(page({ fill: () => "This is a date field." }), { type: "fill_field", target: { ref: "e1" }, value: "soon" })).toMatchObject({ ok: false, error: "not_typeable", message: "This is a date field." });
    expect(performTaskAction(page({ fill: () => ({ chose: "CA - California" }) }), { type: "fill_field", target: { ref: "e1" }, value: "California" })).toEqual({ ok: true, action: "fill_field", message: 'Selected "CA - California" in e1.' });
    expect(performTaskAction(page({ fill: () => false }), { type: "fill_field", target: { ref: "e1" }, value: "x" })).toMatchObject({ ok: false, message: "That element is not a field." });
    expect(performTaskAction(page({ scroll: () => "Nothing moved." }), { type: "scroll", direction: "down" })).toEqual({ ok: true, action: "scroll", message: "Nothing moved." });
    expect(performTaskAction(page(), { type: "scroll", direction: "down" })).toMatchObject({ ok: true, message: "Scrolled down." });
  });
});

describe("the site's own search box", () => {
  const button = { name: "Go", role: "button", tag: "button", type: "submit", inForm: true };
  const field = { name: "Search", role: "searchbox", tag: "input", type: "search", inForm: true };
  it("runs without a question", () => {
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { ...button, search: true })).toEqual({ sensitive: false });
    expect(classifyTaskAction({ type: "key", key: "Enter", modifiers: [] }, { ...field, search: true })).toEqual({ sensitive: false });
  });
  it("still asks for every other form, and for a search button that says it buys", () => {
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, button)).toMatchObject({ sensitive: true, kind: "personal_data" });
    expect(classifyTaskAction({ type: "key", key: "Enter", modifiers: [] }, field)).toMatchObject({ sensitive: true, kind: "personal_data" });
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { ...button, name: "Place order", search: true })).toMatchObject({ sensitive: true, kind: "payment" });
  });
  it("asks about things a page only made clickable when they submit a form or say nothing", () => {
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { name: "Submit", role: "generic", tag: "div", inForm: true })).toMatchObject({ sensitive: true, kind: "personal_data" });
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { name: "", role: "generic", tag: "div" })).toMatchObject({ sensitive: true });
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { name: "Blue shirt", role: "generic", tag: "div" })).toEqual({ sensitive: false });
    // An unlabeled real button by ref is as it was.
    expect(classifyTaskAction({ type: "click", target: { ref: "e1" } }, { name: "", role: "button", tag: "button" })).toEqual({ sensitive: false });
  });
});

describe("back and settling in the runner", () => {
  const act = (actions: unknown[]): StreamEvent => ({ type: "tool_call", id: "a", name: "act", input: { actions } });
  const finish: StreamEvent = { type: "tool_call", id: "f", name: "finish", input: { summary: "Done.", completed: true } };
  function run(turns: StreamEvent[][], pageUrl: () => string, extra: Partial<TaskDeps["page"]> = {}) {
    let i = 0;
    const acts: string[] = [];
    const views: string[] = [];
    const provider: ProviderClient = {
      id: "anthropic",
      async *stream(req) {
        views.push(typeof req.messages[0]!.content === "string" ? req.messages[0]!.content : "");
        for (const e of turns[Math.min(i++, turns.length - 1)]!) yield e;
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
      },
    };
    const deps: TaskDeps = {
      provider, model: "claude-sonnet-5-5", goal: "Compare the lamps", source: "panel", now: Date.now, settleMs: 0, markerLeadMs: 0,
      page: {
        snapshot: async () => ({ url: pageUrl(), title: "Lamps", text: "Lamp", elements: [{ ref: "e1", tag: "a", role: "link", name: "Lamp A" }], truncated: false }),
        probe: async () => ({ x: 1, y: 1, name: "Lamp A", role: "link", tag: "a" }),
        act: async (a) => { acts.push(a.type); return { ok: true, action: a.type, message: "ok" }; },
        overlay: async () => {}, screenshot: async () => null, url: async () => pageUrl(), navigate: async () => {},
        ...extra,
      },
      access: async () => parsePageAccess({}), admin: async () => [], saveAlwaysAllow: async () => {}, confirm: async () => "deny",
      onEvent: () => {}, log: async () => {}, setIcon: async () => {},
      // Long limits pass at once, so a page that never answers is tested without waiting.
      setTimer: (fn, ms) => setTimeout(fn, ms >= 1000 ? 5 : ms),
    };
    return runTask(deps).then((result) => ({ result, acts, views }));
  }

  it("does not go back past the page the task started on", async () => {
    const { result, acts, views } = await run([[act([{ type: "back" }])], [finish]], () => "https://shop.test/list");
    expect(result.status).toBe("done");
    expect(acts).toEqual([]);
    expect(views[1]).toContain("nothing to go back to");
  });

  it("goes back to a page the task itself left, and reads the page afresh before doing more", async () => {
    let url = "https://shop.test/list";
    const { result, acts } = await run(
      [[act([{ type: "click", target: { ref: "e1" } }])], [act([{ type: "back" }, { type: "click", target: { ref: "e1" } }])], [finish]],
      () => url,
      { act: async (a) => { acts2.push(a.type); url = a.type === "back" ? "https://shop.test/list" : "https://shop.test/lamp-a"; return { ok: true, action: a.type, message: "ok" }; } },
    );
    expect(result.status).toBe("done");
    expect(acts).toEqual([]);
    // The click batched after back named an element of the page being left: it never ran.
    expect(acts2).toEqual(["click", "back"]);
  });
  const acts2: string[] = [];

  it("stops, reading nothing, when Back lands on a page from before the task", async () => {
    // The page rewrote its own address (a filter), so the browser's Back leaves the task's pages.
    let url = "https://shop.test/list";
    const acts3: string[] = [];
    const { result, views } = await run(
      [[act([{ type: "click", target: { ref: "e1" } }])], [act([{ type: "back" }])], [finish]],
      () => url,
      { act: async (a) => { acts3.push(a.type); url = a.type === "back" ? "https://mail.test/inbox" : "https://shop.test/list?sort=low"; return { ok: true, action: a.type, message: "ok" }; } },
    );
    expect(acts3).toEqual(["click", "back"]);
    expect(result.status).toBe("blocked");
    expect(result.summary).toContain("Going back left the pages");
    expect(views).toHaveLength(2);
    expect(views.join("\n")).not.toContain("mail.test");
  });

  it("waits for the page to settle after acting, never for long, and not after only waiting", async () => {
    let settles = 0;
    const settle = async (): Promise<void> => { settles++; };
    await run([[act([{ type: "click", target: { ref: "e1" } }])], [act([{ type: "wait", ms: 1 }])], [finish]], () => "https://shop.test/list", { settle });
    expect(settles).toBe(1);
    // A page that never answers (it navigated away) does not hold the task.
    const started = Date.now();
    const { result } = await run([[act([{ type: "click", target: { ref: "e1" } }])], [finish]], () => "https://shop.test/list", { settle: () => Promise.reject(new Error("gone")) });
    expect(result.status).toBe("done");
    const hung = await run([[act([{ type: "click", target: { ref: "e1" } }])], [finish]], () => "https://shop.test/list", { settle: () => new Promise(() => {}) });
    expect(hung.result.status).toBe("done");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
