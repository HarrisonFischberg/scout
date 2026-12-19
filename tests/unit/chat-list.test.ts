import { describe, expect, it } from "vitest";
import { summarizeChats, whenText } from "../../src/chat/list";
import { clearTabStates, conversationForTab, forgetTab } from "../../src/panel/state";
import { appendHistory, clearHistory, deleteConversation, loadConversation, loadHistory, loadPanelHistory, ratingKey, restoreHistory, siteOf, summarizeShared, type HistoryEntry, type StorageArea } from "../../src/settings/settings";

const titles = { label: (q: string) => (q === "SUMMARIZE" ? "Summarize page" : q), coupons: "Find coupons", agent: "Scout mode" };

function fakeStorage(initial: Record<string, unknown> = {}): StorageArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: async (k) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, data[x]])),
    set: async (o) => void Object.assign(data, o),
    clear: async () => void Object.keys(data).forEach((k) => delete data[k]),
  };
}

describe("chats menu (owner request 2026-10-19)", () => {
  it("uses one ownership snapshot for saved titles, per-chat reads, live runs and shared records", async () => {
    const now = Date.now();
    const s = fakeStorage({
      privateConversations: { "1": ["first", "live"], "2": ["second"] },
      history: ["public", "first", "second"].map((conv) => ({
        at: now, conv, question: conv, answer: "fixture", shared: [{ title: conv, host: conv + ".test", status: "read" }],
      })),
    });
    const get = s.get;
    const reads: Array<string | string[]> = [];
    s.get = async (keys) => { reads.push(keys); return get(keys); };
    for (const [key, allowed] of [[undefined, "public"], ["1", "first"], ["2", "second"], ["none", ""]] as const) {
      reads.length = 0;
      const view = await loadPanelHistory(s, "7", now, key);
      expect(reads).toEqual([["history", "privateConversations"]]);
      expect(view.entries.map((e) => e.question)).toEqual(allowed ? [allowed] : []);
      expect(summarizeShared(view.entries).map((e) => e.conv)).toEqual(allowed ? [allowed] : []);
      expect(view.visible("live")).toBe(key === "1");
      expect(await loadConversation(s, "7", now, "first", { privateTab: key })).toHaveLength(key === "1" ? 1 : 0);
    }
    expect(s.data.history).toHaveLength(3);
  });

  it("refuses to display private history on unreadable or damaged ownership data", async () => {
    const s = fakeStorage({ history: [{ at: 5, conv: "first", question: "example", answer: "answer" }] });
    expect((await loadPanelHistory(s, "7", 10)).entries).toHaveLength(1);
    s.data.privateConversations = {};
    expect((await loadPanelHistory(s, "7", 10)).entries).toHaveLength(1);
    for (const invalid of [null, [], 2, { "5": "first" }, { "5": ["first", null] }, { "5": ["first"], "6": ["first"] }, JSON.parse('{"__proto__":["first"]}')]) {
      s.data.privateConversations = invalid;
      await expect(loadPanelHistory(s, "7", 10)).rejects.toThrow("ownership");
    }
    s.get = async () => { throw new Error("read denied"); };
    await expect(loadPanelHistory(s, "7", 10)).rejects.toThrow("read denied");
    expect(s.data.history).toHaveLength(1);
  });

  it("opening another private tab cannot silently discard an unreadable ownership record", async () => {
    const s = fakeStorage({ history: [{ at: 5, conv: "private", question: "q", answer: "a" }], privateConversations: { "1": "private" } });
    await expect(conversationForTab(s, 2, 10, true)).rejects.toThrow("ownership");
    expect(s.data.privateConversations).toEqual({ "1": "private" });
    await expect(loadPanelHistory(s, "7", 11)).rejects.toThrow("ownership");
    expect((await clearHistory(s)).entries).toEqual([]);
    expect(s.data.history).toEqual([]);
  });

  it("drops late private chat, task, coupon and branch writes even after the tab number is reused", async () => {
    const now = Date.now();
    const s = fakeStorage();
    const conv = await conversationForTab(s, 5, now, true);
    const row = { at: now, conv, question: "question", answer: "answer" };
    await forgetTab(s, 5);
    const other = await conversationForTab(s, 5, now + 1, true);
    for (const kind of ["chat", "agent", "coupons"] as const) {
      await appendHistory(s, "7", { ...row, kind }, undefined, "5");
    }
    await appendHistory(s, "7", [row, { ...row, conv: other }], undefined, "5");
    await appendHistory(s, "7", { ...row, conv: "" }, undefined, "5");
    await appendHistory(s, "7", { ...row, conv: other }, undefined, "none");
    expect(await loadHistory(s, "7", now + 2)).toEqual([]);
    await appendHistory(s, "7", { ...row, conv: other }, undefined, "5");
    await appendHistory(s, "7", { ...row, conv: "regular" });
    expect((await loadHistory(s, "7", now + 2)).map((e) => e.conv)).toEqual([other, "regular"]);
  });

  it("one row per chat, newest first, titled by its first question with the site", () => {
    const e: HistoryEntry[] = [
      { at: 100, conv: "a", question: "First in a", answer: "x", kind: "chat", site: "shop.test" },
      { at: 200, conv: "b", question: "SUMMARIZE", answer: "x", kind: "chat" },
      { at: 300, conv: "a", question: "Second in a", answer: "x", kind: "chat" },
      { at: 400, conv: "c", question: "Find the best coupon for this cart.", answer: "x", kind: "coupons", site: "beef.test" },
      { at: 500, conv: "d", question: "Buy socks", answer: "x", kind: "agent" },
      // Saved before per-tab chats: never shown in the panel, so not listed.
      { at: 600, question: "old", answer: "x" },
    ];
    expect(summarizeChats(e, titles)).toEqual([
      { conv: "d", title: "Scout mode: Buy socks", at: 500, count: 1 },
      { conv: "c", title: "Find coupons", at: 400, count: 1, site: "beef.test" },
      { conv: "a", title: "First in a", at: 300, count: 2, site: "shop.test" },
      { conv: "b", title: "Summarize page", at: 200, count: 1 },
    ]);
  });

  it("shortens long titles and folds whitespace", () => {
    const [c] = summarizeChats([{ at: 1, conv: "a", question: "a\n\n  b " + "x".repeat(200), answer: "" }], titles);
    expect(c!.title.startsWith("a b x")).toBe(true);
    expect(c!.title.length).toBeLessThanOrEqual(80);
    expect(c!.title.endsWith("…")).toBe(true);
  });

  it("says when in words", () => {
    const now = new Date(2026, 9, 19, 15, 0).getTime();
    expect(whenText(now - 20_000, now)).toBe("Just now");
    expect(whenText(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(whenText(now - 3 * 3600_000, now)).toBe("3 h ago");
    expect(whenText(new Date(2026, 9, 18, 9, 0).getTime(), now)).toBe("Yesterday");
    expect(whenText(new Date(2026, 9, 12, 9, 0).getTime(), now, "en-US")).toBe("Oct 12");
  });

  it("deletes one chat and keeps the others", async () => {
    const s = fakeStorage({
      history: [
        { at: Date.now() - 2, conv: "a", question: "q1", answer: "x" },
        { at: Date.now() - 1, conv: "b", question: "q2", answer: "x" },
        { at: Date.now(), conv: "a", question: "q3", answer: "x" },
      ],
    });
    await deleteConversation(s, "a");
    expect((await loadHistory(s, "7", Date.now())).map((e) => e.question)).toEqual(["q2"]);
  });

  it("Undo puts a deleted chat back in time order, beside what was saved since", async () => {
    const now = Date.now();
    const s = fakeStorage({
      history: [
        { at: now - 3, conv: "a", question: "q1", answer: "x" },
        { at: now - 2, conv: "b", question: "q2", answer: "x" },
        { at: now - 1, conv: "a", question: "q3", answer: "x" },
      ],
    });
    const removed = await deleteConversation(s, "a");
    expect(removed.entries).toHaveLength(2);
    s.data.history = [...(s.data.history as unknown[]), { at: now, conv: "c", question: "q4", answer: "x" }];
    await restoreHistory(s, removed);
    expect((await loadHistory(s, "7", now)).map((e) => e.question)).toEqual(["q1", "q2", "q3", "q4"]);
  });

  it("Undo after Clear chat history brings back the chats and the ratings", async () => {
    const now = Date.now();
    const s = fakeStorage({ history: [{ at: now, conv: "a", question: "q1", answer: "x" }], ratings: { k: "up" } });
    const before = await clearHistory(s);
    expect(await loadHistory(s, "7", now)).toEqual([]);
    await restoreHistory(s, before);
    expect((await loadHistory(s, "7", now)).map((e) => e.question)).toEqual(["q1"]);
    expect(s.data.ratings).toEqual({ k: "up" });
  });

  it("Undo restores only conversations whose private tabs still own them", async () => {
    const now = Date.now();
    const s = fakeStorage();
    const gone = await conversationForTab(s, 1, now, true);
    const open = await conversationForTab(s, 2, now, true);
    const normal = await conversationForTab(s, 3, now);
    await appendHistory(s, "7", [gone, open, normal].map((conv, i) => ({ at: now + i, conv, question: "q" + i, answer: "a" })));
    s.data.ratings = { [ratingKey("q0", "a")]: "down", [ratingKey("q2", "a")]: "up" };
    const undo = await clearHistory(s);
    await forgetTab(s, 1);
    // The browser can reuse the number for an unrelated private tab.
    await conversationForTab(s, 1, now + 3, true);
    expect(await restoreHistory(s, undo)).toBe(2);
    expect((await loadHistory(s, "7", now + 4)).map((e) => e.conv)).toEqual([open, normal]);
    expect(s.data.ratings).toEqual({ [ratingKey("q2", "a")]: "up" });
  });

  it("Undo of a single deleted chat cannot bring a closed private tab back", async () => {
    const now = Date.now();
    const s = fakeStorage();
    const conv = await conversationForTab(s, 4, now, true);
    await appendHistory(s, "7", { at: now, conv, question: "private", answer: "a" });
    const undo = await deleteConversation(s, conv);
    expect(undo.entries).toHaveLength(1);
    await forgetTab(s, 4);
    expect(await restoreHistory(s, undo)).toBe(0);
    expect(await loadHistory(s, "7", now)).toEqual([]);
  });

  it("keeps the rating when a regular answer shares its key with a forgotten private one", async () => {
    const now = Date.now();
    const s = fakeStorage();
    const priv = await conversationForTab(s, 5, now, true);
    const key = ratingKey("same", "answer");
    await appendHistory(s, "7", [priv, "regular"].map((conv) => ({ at: now, conv, question: "same", answer: "answer" })));
    s.data.ratings = { [key]: "up" };
    const undo = await clearHistory(s);
    await forgetTab(s, 5);
    expect(await restoreHistory(s, undo)).toBe(1);
    expect(s.data.ratings).toEqual({ [key]: "up" });
  });

  it("browser restart invalidates private Undo entries without losing newer chats or ratings", async () => {
    const now = Date.now();
    const s = fakeStorage();
    const conv = await conversationForTab(s, 4, now, true);
    await appendHistory(s, "7", { at: now, conv, question: "private", answer: "a" });
    const undo = await clearHistory(s);
    await clearTabStates(s);
    await appendHistory(s, "7", { at: now + 1, conv: "regular", question: "new", answer: "a" });
    s.data.ratings = { newer: "up" };
    expect(await restoreHistory(s, undo)).toBe(0);
    expect((await loadHistory(s, "7", now + 2)).map((e) => e.question)).toEqual(["new"]);
    expect(s.data.ratings).toEqual({ newer: "up" });
  });

  it("a concurrent save cannot land between the Undo snapshot and clearing history", async () => {
    const now = Date.now();
    const s = fakeStorage({ history: [{ at: now, conv: "a", question: "old", answer: "a" }] });
    const get = s.get;
    let saving: Promise<void> | undefined;
    s.get = async (keys) => {
      const value = await get(keys);
      if (!saving && Array.isArray(keys) && keys.includes("ratings")) {
        saving = appendHistory(s, "7", { at: now + 1, conv: "b", question: "new", answer: "a" });
      }
      return value;
    };
    const undo = await clearHistory(s);
    expect(saving).toBeDefined();
    await saving;
    expect((await loadHistory(s, "7", now + 1)).map((e) => e.question)).toEqual(["new"]);
    await restoreHistory(s, undo);
    expect((await loadHistory(s, "7", now + 1)).map((e) => e.question)).toEqual(["old", "new"]);
  });

  it("still clears if an Undo snapshot cannot be read", async () => {
    const s = fakeStorage({ history: [{ at: 1, conv: "a", question: "q", answer: "a" }], ratings: { k: "up" } });
    s.get = async () => { throw new Error("Storage read failed"); };
    const undo = await clearHistory(s);
    expect(undo.entries).toEqual([]);
    expect(s.data.history).toEqual([]);
    expect(s.data.ratings).toEqual({});
  });

  it("keeps only the host of a page as the chat's site", async () => {
    expect(siteOf("https://www.shop.test/cart?token=abc#x")).toBe("shop.test");
    expect(siteOf("http://127.0.0.1:4317/a")).toBe("127.0.0.1");
    expect(siteOf("safari-web-extension://abc/popup.html")).toBeUndefined();
    expect(siteOf("not a url")).toBeUndefined();
    expect(siteOf(undefined)).toBeUndefined();
    // Stored data is untrusted: anything but a host is dropped.
    const s = fakeStorage({ history: [{ at: Date.now(), conv: "a", question: "q", answer: "x", site: "<img src=x>" }, { at: Date.now(), conv: "b", question: "q", answer: "x", site: "ok.test" }] });
    expect((await loadHistory(s, "7", Date.now())).map((e) => e.site)).toEqual([undefined, "ok.test"]);
  });
});
