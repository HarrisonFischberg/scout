import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_START_TIMEOUT_MS, PageListener, pageListenPoll, pageListenStart, pageListenStop, POLL_MS, type RunInTab } from "../../src/panel/page-listen";

// iPhone mic fallback (owner bug report 2026-10-20): the recognizer runs in the
// page. Here "the page" is this global, with a recognizer the test drives.
class PageRec {
  static last: PageRec | null = null;
  static silent = false;
  lang = "";
  continuous = false;
  interimResults = false;
  onstart: (() => void) | null = null;
  onaudiostart: (() => void) | null = null;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  aborted = false;
  constructor() {
    PageRec.last = this;
  }
  start(): void {
    if (!PageRec.silent) this.onstart?.();
  }
  stop(): void {
    this.onend?.();
  }
  abort(): void {
    this.aborted = true;
    this.onerror?.({ error: "aborted" });
    this.onend?.();
  }
  say(text: string, final: boolean): void {
    this.onresult?.({ results: [{ isFinal: final, 0: { transcript: text } }] });
  }
}

const g = globalThis as unknown as Record<string, unknown>;
const run: RunInTab = async (func, args) => func(...args);
const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(POLL_MS);
};

describe("mic listens from the page when the panel can't (iPhone, 2026-10-20)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    g.webkitSpeechRecognition = PageRec;
    PageRec.silent = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete g.webkitSpeechRecognition;
    delete g.__scoutListen;
    delete g.__scoutListenGeneration;
  });

  it("passes the page's words to the panel and ends cleanly on stop", async () => {
    const l = new PageListener(run, "en-US");
    const seen: Array<[string, boolean]> = [];
    const ends: Array<string | undefined> = [];
    l.start({ onText: (t, f) => seen.push([t, f]), onEnd: (e) => ends.push(e) });
    await flush();
    const rec = PageRec.last!;
    expect(rec.continuous).toBe(true);
    expect(rec.lang).toBe("en-US");
    rec.say("cheap  shoes ", false);
    await flush();
    rec.say("cheap shoes", true);
    await flush();
    expect(seen).toEqual([["cheap shoes", false], ["cheap shoes", true]]);
    l.stop();
    await flush();
    expect(ends).toEqual([undefined]);
    expect(l.active).toBe(false);
    expect(g.__scoutListen).toBeUndefined();
  });

  it("does not start polling when the start reply arrives after timeout", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let polls = 0;
    const delayed: RunInTab = async (func, args) => {
      const result = func(...args);
      if (Object.is(func, pageListenStart)) await gate;
      if (Object.is(func, pageListenPoll)) polls++;
      return result;
    };
    const listener = new PageListener(delayed, "en-US", 10);
    const end = vi.fn();
    listener.start({ onText: vi.fn(), onEnd: end });
    await flush();
    release();
    await flush();
    await flush();
    expect(end).toHaveBeenCalledWith("no-start");
    expect(polls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives Safari time to ask, then ends with no-start and aborts", async () => {
    PageRec.silent = true;
    const l = new PageListener(run, "en-US");
    const ends: Array<string | undefined> = [];
    l.start({ onText: () => undefined, onEnd: (e) => ends.push(e) });
    await vi.advanceTimersByTimeAsync(PAGE_START_TIMEOUT_MS - POLL_MS);
    expect(ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(ends).toEqual(["no-start"]);
    expect(PageRec.last!.aborted).toBe(true);
    expect(pageListenPoll("expired")).toBeNull();
    expect(g.__scoutListen).toBeUndefined();
  });

  it.each(["replacement", "cancel", "stop", "timeout"])("rejects a late injection after %s", async (action) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let starts = 0;
    const slow: RunInTab = async (func, args) => {
      if (Object.is(func, pageListenStart) && ++starts === 1) await gate;
      return func(...args);
    };
    const listener = new PageListener(slow, "en-US");
    const handlers = { onText: vi.fn(), onEnd: vi.fn() };
    PageRec.last = null;
    listener.start(handlers);
    if (action === "replacement") listener.start(handlers);
    if (action === "cancel") listener.cancel();
    if (action === "stop") listener.stop();
    if (action === "timeout") await vi.advanceTimersByTimeAsync(PAGE_START_TIMEOUT_MS);
    await flush();
    const replacement = PageRec.last as PageRec | null;
    release();
    await flush();
    expect(PageRec.last).toBe(replacement);
    if (action === "replacement") {
      expect(replacement?.aborted).toBe(false);
      replacement?.say("new words", true);
      await flush();
      expect(handlers.onText).toHaveBeenCalledWith("new words", true);
      listener.cancel();
    }
    expect(g.__scoutListen).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("old polls and aborts cannot consume a newer transcript", () => {
    pageListenStart("en-US", "first");
    pageListenStart("en-US", "second");
    PageRec.last!.say("second draft", true);
    PageRec.last!.stop();
    pageListenStop(true, "first");
    expect(pageListenPoll("first")).toBeNull();
    expect(pageListenPoll("second")?.text).toBe("second draft");
    expect(g.__scoutListen).toBeUndefined();
  });

  it("bounds an unanswered poll after startup and releases the page", async () => {
    let polls = 0;
    const stalled: RunInTab = async (func, args) => {
      if (Object.is(func, pageListenPoll) && ++polls > 1) await new Promise<void>(() => {});
      return func(...args);
    };
    const listener = new PageListener(stalled, "en-US");
    const end = vi.fn();
    listener.start({ onText: vi.fn(), onEnd: end });
    await vi.advanceTimersByTimeAsync(PAGE_START_TIMEOUT_MS + 3 * POLL_MS);
    expect(polls).toBe(2);
    expect(end).toHaveBeenCalledWith("page-unavailable");
    expect(PageRec.last!.aborted).toBe(true);
    expect(g.__scoutListen).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports the page's refusal", async () => {
    const l = new PageListener(run, "en-US");
    const ends: Array<string | undefined> = [];
    l.start({ onText: () => undefined, onEnd: (e) => ends.push(e) });
    await flush();
    PageRec.last!.onerror?.({ error: "not-allowed" });
    PageRec.last!.onend?.();
    await flush();
    expect(ends).toEqual(["not-allowed"]);
  });

  it("a page Scout can't run in ends at once", async () => {
    const l = new PageListener(async () => {
      throw new Error("no access");
    }, "en-US");
    const ends: Array<string | undefined> = [];
    l.start({ onText: () => undefined, onEnd: (e) => ends.push(e) });
    await flush();
    expect(ends).toEqual(["page-unavailable"]);
    delete g.webkitSpeechRecognition;
    const l2 = new PageListener(run, "en-US");
    l2.start({ onText: () => undefined, onEnd: (e) => ends.push(e) });
    await flush();
    expect(ends).toEqual(["page-unavailable", "unsupported"]);
  });

  it("a page that reloads mid-dictation ends it", async () => {
    const l = new PageListener(run, "en-US");
    const ends: Array<string | undefined> = [];
    l.start({ onText: () => undefined, onEnd: (e) => ends.push(e) });
    await flush();
    delete g.__scoutListen;
    await flush();
    expect(ends).toEqual(["page-unavailable"]);
  });
});
