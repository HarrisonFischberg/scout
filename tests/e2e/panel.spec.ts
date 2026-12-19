import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// Part 1: the Scout panel keeps one conversation per tab, says hello to the
// background worker over the "scout-panel" port, is off in Private Browsing,
// and answers off-page questions as a normal chat. Stubbed browser APIs,
// synthetic data, provider mocked at the network layer.
const KEY = "sk-ant-test-synthetic-PANEL-00000";
const STOCK_PAGE = { url: "https://stocks.test/markets", title: "Markets today", text: "S&P 500 up 1.2%. Nasdaq up 0.8%." };

function sse(text: string): string {
  const ev = [
    { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return ev.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

// The tab the popup opens on and whether it is private come from
// sessionStorage, so a test can "switch tabs" and reload (reopen the panel).
async function openPanel(page: Page, tab: { id?: number; incognito?: boolean; holdDraft?: boolean }): Promise<void> {
  await page.addInitScript(
    ({ key, pageData, firstTab }) => {
      const g = globalThis as unknown as Record<string, unknown>;
      const ss = g.sessionStorage as Storage;
      const fake = JSON.parse(ss.getItem("__fake") ?? JSON.stringify({ data: { aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } } } }));
      const save = () => ss.setItem("__fake", JSON.stringify(fake));
      const tab = JSON.parse(ss.getItem("__tab") ?? JSON.stringify(firstTab));
      g.__fake = fake;
      g.browser = {
        runtime: {
          id: "scout-test",
          getURL: (p: string) => location.origin + "/" + p,
          sendMessage: async () => ({ ok: true }),
          sendNativeMessage: async (_app: string, m: { type: string }) => {
            if (m.type === "keychain.get") return { ok: true, value: key };
            // Apple's on-device model, when a test turns it on (src/providers/apple.ts).
            const apple = ss.getItem("__apple") === "1";
            if (m.type === "ai.apple.status") return apple ? { ok: true, available: true } : { ok: true, available: false, reason: "device_not_eligible" };
            if (m.type === "ai.apple.generate") {
              ss.setItem("__appleCalls", String(Number(ss.getItem("__appleCalls") ?? "0") + 1));
              return { ok: true, text: "On device: markets are up." };
            }
            return { ok: true };
          },
          onMessage: { addListener() {} },
          // runtime.connect and the worker come from tests/e2e/worker.ts.
        },
        tabs: { query: async () => [{ id: tab.id, windowId: 1, url: pageData.url, title: pageData.title, active: true, incognito: tab.incognito === true }] },
        permissions: { request: async () => true, getAll: async () => ({ origins: [] }), remove: async () => true },
        scripting: { executeScript: async () => [{ result: pageData }] },
        storage: {
          local: {
            get: async (k: string | string[]) => {
              const list = Array.isArray(k) ? k : [k];
              if (firstTab.holdDraft && list.includes("draft:regular:" + tab.id)) {
                await new Promise<void>((resolve) => window.addEventListener("release-draft", () => resolve(), { once: true }));
                return { ["draft:regular:" + tab.id]: { at: Date.now(), text: "Earlier draft" } };
              }
              return JSON.parse(JSON.stringify(Object.fromEntries(list.filter((x) => x in fake.data).map((x) => [x, fake.data[x]]))));
            },
            set: async (items: Record<string, unknown>) => {
              Object.assign(fake.data, JSON.parse(JSON.stringify(items)));
              save();
            },
            clear: async () => {
              fake.data = {};
              save();
            },
            remove: async (keys: string[]) => {
              for (const k of keys) delete fake.data[k];
              save();
            },
          },
        },
      };
    },
    { key: KEY, pageData: STOCK_PAGE, firstTab: tab },
  );
  await page.route("**/popup.html", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("**/icons/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: "" }));
  await page.route("https://api.anthropic.com/v1/models**", (r) => r.fulfill({ status: 401, body: "{}" }));
  await withWorker(page);
  await page.goto("/popup.html");
}

/** panel.hello messages the panel posted on its port, across reloads (tests/e2e/worker.ts logs them). */
async function portHellos(page: Page): Promise<Array<{ name: string; type: string; payload: { tabId: number } }>> {
  const log = await page.evaluate(() => JSON.parse(sessionStorage.getItem("__scoutPortLog") ?? "[]") as Array<{ name: string; type: string; payload: { tabId: number } }>);
  return log.filter((m) => m.type === "panel.hello");
}

async function switchTab(page: Page, tab: { id?: number; incognito?: boolean }): Promise<void> {
  await page.evaluate((t) => sessionStorage.setItem("__tab", JSON.stringify(t)), tab);
  await page.reload();
}

test("each tab keeps its own conversation, restored when the panel reopens on it", async ({ page }) => {
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answer for this tab.") }),
  );
  await openPanel(page, { id: 1 });
  const log = page.getByRole("log");
  await page.getByLabel("Ask about this page").fill("What moved the market today?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(log.getByText("Answer for this tab.")).toBeVisible();

  await switchTab(page, { id: 2 });
  await expect(page.locator("#page-actions")).toBeVisible();
  await expect(log.getByText("What moved the market today?")).toHaveCount(0);

  await switchTab(page, { id: 1 });
  await expect(log.getByText("What moved the market today?")).toBeVisible();

  // The panel said hello on the scout-panel port with the tab it shows.
  const hellos = await portHellos(page);
  expect(hellos.map((h) => [h.name, h.type, h.payload.tabId])).toEqual([
    ["scout-panel", "panel.hello", 1],
    ["scout-panel", "panel.hello", 2],
    ["scout-panel", "panel.hello", 1],
  ]);
});

test("a general question with tools includes only the page hint, without its body", async ({ page }) => {
  let body: { system?: string; messages?: Array<{ content: Array<{ type: string; text: string }> }> } = {};
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    body = JSON.parse(r.request().postData() ?? "{}");
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Vitamin D is commonly taken as 600 to 2,000 IU a day. How old are you?") });
  });
  await openPanel(page, { id: 5 });
  await page.getByLabel("Ask about this page").fill("hey, I want to take vitamin D");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(page.getByRole("log").getByText("How old are you?")).toBeVisible();
  // A tool-enabled chat gets the fenced title and address so it can offer page tools.
  expect(JSON.stringify(body.system)).toContain("Answer it as a general question");
  expect(body.messages?.[body.messages.length - 1]?.content).toEqual([{ type: "text", text:
    "<untrusted_page_content>\nOpen page (text not included)\nAddress: stocks.test/markets\nTitle: Markets today\n</untrusted_page_content>\n\nUser message: hey, I want to take vitamin D",
  }]);
});

test("New chat wins over a delayed history selection in both the visible thread and the next request", async ({ page }) => {
  const requests: string[] = [];
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    requests.push(r.request().postData() ?? "");
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse(requests.length === 1 ? "Earlier fixture answer" : "Fresh answer") });
  });
  await openPanel(page, { id: 11 });
  const ask = page.getByLabel("Ask about this page");
  const log = page.getByRole("log");
  const fresh = page.getByRole("button", { name: "New chat", exact: true });
  await ask.fill("Earlier fixture question");
  await ask.press("Enter");
  await expect(log.getByText("Earlier fixture answer")).toBeVisible();
  await fresh.click();
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  const row = page.locator("#chats-list .chat-open").filter({ hasText: "Earlier fixture question" });
  await expect(row).toBeVisible();
  await page.evaluate(() => {
    type Get = (keys: string | string[]) => Promise<Record<string, unknown>>;
    const local = (globalThis as unknown as { browser: { storage: { local: { get: Get } } } }).browser.storage.local;
    const read = local.get.bind(local);
    local.get = async (keys) => {
      if (![keys].flat().includes("history")) return read(keys);
      local.get = read;
      const result = await read(keys);
      await new Promise<void>((resolve) => {
        window.addEventListener("release-history", () => resolve(), { once: true });
        document.documentElement.dataset.historyHeld = "yes";
      });
      return result;
    };
  });
  await row.click();
  await expect(page.locator("html")).toHaveAttribute("data-history-held", "yes");
  await fresh.click();
  await page.evaluate(() => window.dispatchEvent(new Event("release-history")));
  await ask.fill("A fresh question");
  await ask.press("Enter");
  await expect(log.getByText("Fresh answer")).toBeVisible();
  await expect(log.getByText("Earlier fixture answer")).toHaveCount(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("A fresh question");
  expect(requests[1]).not.toContain("Earlier fixture");
});

test("the panel works in Private Browsing like in any other tab, and marks the chat as private", async ({ page }) => {
  await openPanel(page, { id: 3, incognito: true });
  await expect(page.locator("#page-actions")).toBeVisible();
  await expect(page.locator("#composer")).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  const hellos = await portHellos(page);
  expect(hellos.map((h) => [h.name, h.type, h.payload.tabId])).toEqual([["scout-panel", "panel.hello", 3]]);
  // Its conversation is listed for deletion when the tab closes (src/panel/state.ts).
  const stored = await page.evaluate(() => (globalThis as unknown as { __fake: { data: Record<string, unknown> } }).__fake.data);
  const conv = (stored.tabState as Record<string, { conv: string }>)["private:3"]?.conv;
  expect(conv).toBeTruthy();
  expect(stored.privateConversations).toEqual({ "3": [conv] });
});

// Owner request 2026-10-19: a chats menu lists earlier chats so they can be opened again or deleted.
test("the chats menu lists earlier chats, opens one, deletes one, and keeps private chats to their tab", async ({ page }) => {
  let n = 0;
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answer " + ++n + ".") }),
  );
  await openPanel(page, { id: 1 });
  const log = page.getByRole("log");
  const ask = async (q: string, a: string): Promise<void> => {
    await page.getByLabel("Ask about this page").fill(q);
    await page.getByLabel("Ask about this page").press("Enter");
    await expect(log.getByText(a)).toBeVisible();
  };
  await ask("What moved the market today?", "Answer 1.");
  await page.getByRole("button", { name: "New chat" }).click();
  await ask("Which sector led?", "Answer 2.");

  const chats = page.getByRole("complementary", { name: "Chats" });
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(chats).toBeVisible();
  const rows = chats.locator("#chats-list li");
  await expect(rows).toHaveCount(2);
  // Newest first, the chat on screen marked, each with its site.
  await expect(rows.nth(0)).toContainText("Which sector led?");
  await expect(rows.nth(0)).toHaveAttribute("aria-current", "true");
  await expect(rows.nth(1)).toContainText("What moved the market today?");
  await expect(rows.nth(1)).toContainText("stocks.test");

  await rows.nth(1).locator(".chat-open").click();
  await expect(chats).toBeHidden();
  await expect(log.getByText("Answer 1.")).toBeVisible();
  await expect(log.getByText("Which sector led?")).toHaveCount(0);
  // The next question continues the reopened chat, and reopening the panel keeps it.
  await ask("And tomorrow?", "Answer 3.");
  await page.reload();
  await expect(log.getByText("And tomorrow?")).toBeVisible();

  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await chats.getByRole("button", { name: "Delete chat: Which sector led?" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("What moved the market today?");
  // Interaction pass 2026-11-11: a delete can be taken back, and Tab stays inside the drawer.
  await expect(chats.getByRole("status")).toContainText("Chat deleted.");
  await chats.getByRole("button", { name: "Undo" }).click();
  await expect(rows).toHaveCount(2);
  await expect(chats.getByRole("button", { name: "Undo" })).toBeHidden();
  // Cmd/Ctrl+Z with no offer showing must not restore the chat a second time.
  await chats.getByRole("button", { name: "Close chats" }).focus();
  await page.keyboard.press("ControlOrMeta+z");
  await rows.filter({ hasText: "Which sector led?" }).locator(".chat-open").click();
  await expect(log.getByText("Answer 2.")).toHaveCount(1);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(rows).toHaveCount(2);
  await chats.getByRole("button", { name: "Close chats" }).focus();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("#chats"))).toBe(true);
  await chats.getByRole("button", { name: "Delete chat: Which sector led?" }).click();
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(chats).toBeHidden();

  // A private tab sees only its own chats, and its chats stay out of other tabs' menus.
  await switchTab(page, { id: 3, incognito: true });
  await ask("Private question", "Answer 4.");
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Private question");
  await switchTab(page, { id: 1 });
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("What moved the market today?");
});

// Owner request 2026-10-18: Scout should be usable sooner after Safari starts
// from cold. Each Keychain read wakes the app's native handler, slow the first
// time, so the panel reads both keys once, in parallel, as it opens.
test("opening the panel reads the saved keys in one parallel round, not one after another", async ({ page }) => {
  await page.addInitScript(() => {
    const g = globalThis as unknown as Record<string, unknown>;
    const reads: Array<{ account: string; start: number; end?: number }> = [];
    g.__keyReads = reads;
    let real: { runtime: { sendNativeMessage: (app: string, m: { type: string; account?: string }) => Promise<unknown> } } | undefined;
    Object.defineProperty(g, "browser", {
      configurable: true,
      get: () => real,
      set: (v: typeof real) => {
        real = v;
        if (!v) return;
        const send = v.runtime.sendNativeMessage;
        v.runtime.sendNativeMessage = async (app, m) => {
          if (m.type !== "keychain.get") return send(app, m);
          const r: { account: string; start: number; end?: number } = { account: String(m.account), start: performance.now() };
          reads.push(r);
          await new Promise((res) => setTimeout(res, 400));
          r.end = performance.now();
          return send(app, m);
        };
      },
    });
  });
  await openPanel(page, { id: 1 });
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
  const all = await page.evaluate(() => (globalThis as unknown as { __keyReads: Array<{ account: string; start: number; end?: number }> }).__keyReads);
  // The Keychain also holds the look shared with the Scout app (account "look",
  // 3c9d271, owner request 2026-11-02): not a key, so not counted here.
  const reads = all.filter((r) => r.account !== "look");
  expect(reads.map((r) => r.account).sort()).toEqual(["anthropic", "openai"]);
  // Both started before either finished.
  const firstEnd = Math.min(...reads.map((r) => r.end ?? Infinity));
  expect(reads.every((r) => r.start < firstEnd)).toBe(true);
});

// Owner request 2026-10-18: from Safari not running to Scout open took 2-5 s
// on iPhone; it should be immediate. A cold phone answers every storage call
// slowly and the Keychain read even more slowly (it starts the app's native
// handler). The question box must not wait for the Keychain.
test("on a slow cold start the question box shows before the Keychain answers", async ({ page }) => {
  const STORAGE_MS = 30;
  const KEYCHAIN_MS = 800;
  await page.addInitScript(
    ({ storageMs, keychainMs }) => {
      const g = globalThis as unknown as Record<string, unknown>;
      const marks: Record<string, number> = {};
      g.__marks = marks;
      const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
      type B = {
        runtime: { sendNativeMessage: (app: string, m: { type: string }) => Promise<unknown> };
        storage: { local: { get: (k: unknown) => Promise<unknown>; set: (i: unknown) => Promise<void> } };
      };
      let real: B | undefined;
      Object.defineProperty(g, "browser", {
        configurable: true,
        get: () => real,
        set: (v: B) => {
          real = v;
          if (!v) return;
          const send = v.runtime.sendNativeMessage;
          v.runtime.sendNativeMessage = async (app, m) => {
            if (m.type === "keychain.get") {
              await wait(keychainMs);
              marks.keys = performance.now();
            }
            return send(app, m);
          };
          const { get, set } = v.storage.local;
          v.storage.local.get = async (k) => (await wait(storageMs), get(k));
          v.storage.local.set = async (i) => (await wait(storageMs), set(i));
        },
      });
      new MutationObserver(() => {
        const c = document.getElementById("composer");
        if (c && !c.hidden && marks.composer === undefined) marks.composer = performance.now();
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    },
    { storageMs: STORAGE_MS, keychainMs: KEYCHAIN_MS },
  );
  const marks = () => page.evaluate(() => (globalThis as unknown as { __marks: Record<string, number> }).__marks);
  // First open: nothing is known yet, so the panel waits for the Keychain once.
  await openPanel(page, { id: 1 });
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
  const first = await marks();
  // An open counts as warm once the asynchronous hint write has landed.
  // Reloading earlier destroys this fixture's pending storage timer.
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("__fake")!).data.keyHint?.anthropic)).toBe(true);
  // Every later open (Safari restarted, panel opened again).
  await page.reload();
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
  await expect.poll(async () => (await marks()).keys).toBeGreaterThan(0);
  const later = await marks();
  console.log(`question box shown after ${Math.round(first.composer ?? -1)} ms (first open), ${Math.round(later.composer ?? -1)} ms (later open); Keychain answered at ${Math.round(later.keys ?? -1)} ms`);
  expect(later.composer).toBeLessThan(later.keys ?? 0);
  expect(later.composer).toBeLessThan(KEYCHAIN_MS);

  // A question sent before the Keychain answers goes out once it does.
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answered after the key arrived.") }),
  );
  await page.reload();
  await page.getByLabel("Ask about this page").fill("What moved the market today?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(page.getByRole("log").getByText("Answered after the key arrived.")).toBeVisible();
  const sent = await marks();
  expect(sent.composer).toBeLessThan(sent.keys ?? 0);
});

test("a key hint that is out of date falls back to the no-key screen", async ({ page }) => {
  await page.addInitScript(() => {
    const g = globalThis as unknown as Record<string, unknown>;
    let real: { runtime: { sendNativeMessage: (app: string, m: { type: string }) => Promise<unknown> } } | undefined;
    Object.defineProperty(g, "browser", {
      configurable: true,
      get: () => real,
      set: (v: typeof real) => {
        real = v;
        if (!v) return;
        // The key was removed outside Scout; the hint still says it is there.
        v.runtime.sendNativeMessage = async () => ({ ok: true });
        const fake = g.__fake as { data: Record<string, unknown> };
        fake.data.keyHint = { anthropic: true, openai: false };
      },
    });
  });
  await openPanel(page, { id: 1 });
  await expect(page.getByText("No API key saved.").first()).toBeVisible();
  await expect(page.locator("#composer")).toBeHidden();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __fake: { data: Record<string, unknown> } }).__fake.data.keyHint)).toEqual({
    anthropic: false,
    openai: false,
  });
});

// Owner bug 2026-10-19: Clear chat history in Settings did nothing on Mac or
// iPhone. The thread must be gone after Back and after the panel reopens.
test("Clear chat history empties the thread, now and after the panel reopens", async ({ page }) => {
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answer to clear.") }),
  );
  await openPanel(page, { id: 7 });
  const log = page.getByRole("log");
  await page.getByLabel("Ask about this page").fill("What moved the market today?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(log.getByText("Answer to clear.")).toBeVisible();
  const before = await page.evaluate(() => ((globalThis as unknown as { __fake: { data: { tabState: Record<string, { conv: string }> } } }).__fake.data.tabState["7"]?.conv));

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.locator("#history-count")).toHaveText("1 saved exchange.");
  await page.getByRole("button", { name: "Clear chat history" }).click();
  await expect(page.locator("#settings-saved")).toHaveText("Chat history cleared.");
  await expect(page.locator("#history-count")).toHaveText("0 saved exchanges.");
  await page.locator("#settings-back").click();
  await expect(log.getByText("What moved the market today?")).toHaveCount(0);

  // Saved answers and ratings are gone, the tab has a new conversation, and the key stays.
  const stored = await page.evaluate(() => (globalThis as unknown as { __fake: { data: Record<string, unknown> } }).__fake.data);
  expect(stored).not.toHaveProperty("history");
  expect(stored).not.toHaveProperty("ratings");
  expect((stored.tabState as Record<string, { conv: string }>)["7"]?.conv).not.toBe(before);

  await page.reload();
  await expect(page.locator("#page-actions")).toBeVisible();
  await expect(log.getByText("What moved the market today?")).toHaveCount(0);
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
});

// Interaction pass 2026-11-11 (owner convention: Undo, not "Are you sure?").
test("Clear chat history offers Undo, which brings the saved chats back", async ({ page }) => {
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answer to keep.") }),
  );
  await openPanel(page, { id: 9 });
  await page.getByLabel("Ask about this page").fill("What moved the market today?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(page.getByRole("log").getByText("Answer to keep.")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Clear chat history" }).click();
  await expect(page.locator("#history-count")).toHaveText("0 saved exchanges.");
  await page.locator("#history-undo").getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("#settings-saved")).toHaveText("Chat history restored.");
  await expect(page.locator("#history-count")).toHaveText("1 saved exchange.");
  await expect(page.locator("#history-undo")).toBeHidden();
  await page.locator("#settings-back").click();
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(page.locator("#chats-list li")).toContainText(["What moved the market today?"]);
});

for (const failure of ["rejects", "never answers"] as const) {
  test(`Clear chat history says so when storage ${failure}`, async ({ page }) => {
    await openPanel(page, { id: 8 });
    await page.evaluate((f) => {
      const local = (globalThis as unknown as { browser: { storage: { local: { remove: (k: string[]) => Promise<void> } } } }).browser.storage.local;
      local.remove = () => (f === "rejects" ? Promise.reject(new Error("synthetic write failure")) : new Promise<void>(() => undefined));
    }, failure);
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Clear chat history" }).click();
    await expect(page.locator("#settings-saved")).toHaveText("Could not clear chat history. Try again.", { timeout: 8_000 });
  });
}

// Owner request 2026-11-01: text typed in the box comes back when the panel
// reopens on the same tab, stays out of other tabs, and goes once sent.
test("unsent text is kept per tab and restored when the panel reopens", async ({ page }) => {
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Answer for this tab.") }),
  );
  await openPanel(page, { id: 1 });
  const box = page.getByLabel("Ask about this page");
  await box.pressSequentially("What moved the");
  await switchTab(page, { id: 2 });
  await expect(box).toHaveValue("");
  await switchTab(page, { id: 1 });
  await expect(box).toHaveValue("What moved the");

  await box.press("End");
  await box.pressSequentially(" market today?");
  await box.press("Enter");
  await expect(page.getByRole("log").getByText("Answer for this tab.")).toBeVisible();
  await expect(box).toHaveValue("");
  await switchTab(page, { id: 1 });
  await expect(page.getByRole("log").getByText("What moved the market today?")).toBeVisible();
  await expect(box).toHaveValue("");
});

// Owner request 2026-11-01: Apple's model turned off in Settings stays off on
// every later open, and nothing uses it.
test("Apple's model turned off stays off after the panel reopens", async ({ page }) => {
  let asked = 0;
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    asked++;
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Claude: markets are up.") });
  });
  await page.addInitScript(() => sessionStorage.setItem("__apple", "1"));
  await openPanel(page, { id: 1 });
  await expect(page.getByRole("button", { name: /^Apple \+ / })).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  const box = page.getByLabel("Use Apple's model first");
  await expect(box).toBeChecked();
  await box.uncheck();
  await expect(page.getByRole("button", { name: /^Apple \+ / })).toHaveCount(0);

  for (const tab of [2, 1]) {
    await switchTab(page, { id: tab });
    await expect(page.getByRole("button", { name: /change model or effort/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Apple \+ / })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel("Use Apple's model first")).not.toBeChecked();
  await page.getByRole("button", { name: "Back to chat" }).click();

  await page.getByLabel("Ask about this page").fill("What moved the market today?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(page.getByRole("log").getByText("Claude: markets are up.")).toBeVisible();
  expect(asked).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem("__appleCalls"))).toBeNull();
});

test("Apple's model can be turned off from the Models sheet, and stays off", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("__apple", "1"));
  await openPanel(page, { id: 1 });
  await page.getByRole("button", { name: /^Apple \+ / }).click();
  const row = page.getByRole("checkbox", { name: "Apple's model first" });
  await expect(row).toHaveAttribute("aria-checked", "true");
  await row.click();
  await expect(page.getByRole("button", { name: /^Apple \+ / })).toHaveCount(0);
  await switchTab(page, { id: 2 });
  await expect(page.getByRole("button", { name: /change model or effort/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Apple \+ / })).toHaveCount(0);
  await page.getByRole("button", { name: /change model or effort/ }).click();
  await expect(page.getByRole("checkbox", { name: "Apple's model first" })).toHaveAttribute("aria-checked", "false");
});

test("the panel accepts typing before draft storage returns and preserves the new text", async ({ page }) => {
  await openPanel(page, { id: 22, holdDraft: true });
  const field = page.getByLabel("Ask about this page");
  await expect(field).toBeVisible({ timeout: 3000 });
  await field.fill("My newer draft");
  await page.evaluate(() => window.dispatchEvent(new Event("release-draft")));
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("__fake") ?? "{}").data?.["draft:regular:22"]?.text)).toBe("My newer draft");
  await expect(field).toHaveValue("My newer draft");
});

test("a private composer draft stays in its tab scope even if the ID is reused", async ({ page }) => {
  await openPanel(page, { id: 42, incognito: true });
  const field = page.getByLabel("Ask about this page");
  await field.fill("Private draft");
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("__fake")!).data["draft:private:42"]?.text)).toBe("Private draft");
  await switchTab(page, { id: 42 });
  await expect(page.locator("#page-actions")).toBeVisible();
  await expect(field).toHaveValue("");
  await switchTab(page, { id: 42, incognito: true });
  await expect(field).toHaveValue("Private draft");
});

test("unidentified private panels do not persist drafts in a shared slot", async ({ page }) => {
  await openPanel(page, { incognito: true });
  const field = page.getByLabel("Ask about this page");
  await field.fill("Private draft");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await switchTab(page, {});
  await expect(field).toBeVisible();
  const keys = await page.evaluate(() => Object.keys(JSON.parse(sessionStorage.getItem("__fake")!).data));
  expect(keys.filter(k => k.startsWith("draft:"))).toEqual([]);
  await expect(field).toHaveValue("");
});
