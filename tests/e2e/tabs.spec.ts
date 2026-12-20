import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// Loads the built popup (run `npm run build` first) with a stubbed `browser`
// namespace holding two fixture tabs. The provider is mocked at the network
// layer: no live API call.
const TABS = [
  { id: 1, title: "Test shop", url: "https://shop.test/a", active: true },
  { id: 2, title: "Reviews of Widget", url: "https://reviews.test/widget", active: false },
];
const PAGES: Record<number, { url: string; title: string; text: string }> = {
  1: { url: TABS[0]!.url, title: TABS[0]!.title, text: "Widget costs $10. Free shipping." },
  2: { url: TABS[1]!.url, title: TABS[1]!.title, text: "Customers rate the Widget 4.5 stars." },
};

function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => "event: " + String(e.type) + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

const ANSWER = sse([
  { type: "message_start", message: { usage: { input_tokens: 60, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "It costs $10 (Test shop) and is rated 4.5 stars (Reviews of Widget)." },
  },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
]);

async function openPopup(page: Page, opts: { backgroundReadFails?: boolean } = {}): Promise<{ bodies: string[] }> {
  const bodies: string[] = [];
  await page.addInitScript(
    ({ tabs, pages, backgroundReadFails }) => {
      const stub = {
        runtime: {
          sendMessage: async () => ({ ok: true }),
          sendNativeMessage: async () => ({ ok: true, value: "sk-test-synthetic" }),
          onMessage: { addListener() {} },
        },
        // Sharing with the provider already allowed (consent.spec.ts covers asking).
        storage: { local: { get: async (k: string | string[]) => (([] as string[]).concat(k).includes("aiConsent") ? { aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } } } : {}), set: async () => undefined, clear: async () => undefined } },
        tabs: {
          update: async (id: number) => {
            const state = globalThis as unknown as { __switches?: number[] };
            (state.__switches ??= []).push(id);
            if (id === 2) (globalThis as unknown as { __scoutDropPorts: () => void }).__scoutDropPorts();
            for (const t of tabs) t.active = t.id === id;
          },
          query: async (info: { active?: boolean }) => {
            if (!info.active) {
              const state = globalThis as unknown as { __lists?: number };
              state.__lists = (state.__lists ?? 0) + 1;
            }
            return info.active ? tabs.filter((t) => t.active) : tabs;
          },
        },
        permissions: { request: async () => true },
        scripting: {
          executeScript: async (inj: { target: { tabId: number } }) => {
            // iOS Safari: scripting a background tab fails (T018).
            if (backgroundReadFails && !tabs.find((t) => t.id === inj.target.tabId)?.active) {
              throw new Error("No tab with id");
            }
            return [{ result: pages[inj.target.tabId] }];
          },
        },
      };
      (globalThis as unknown as { browser: unknown }).browser = stub;
    },
    { tabs: TABS, pages: PAGES, backgroundReadFails: opts.backgroundReadFails === true },
  );
  await page.route("**/popup.html", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("https://api.anthropic.com/**", async (r) => {
    bodies.push(r.request().postData() ?? "");
    await r.fulfill({ status: 200, contentType: "text/event-stream", body: ANSWER });
  });
  await withWorker(page);
  await page.goto("/popup.html");
  return { bodies };
}

// Owner, 2026-10-17: the + menu no longer has Attach tabs; typing @ attaches one.
async function attachByMention(page: Page, title: string): Promise<void> {
  const field = page.getByLabel("Ask about this page");
  await field.fill("@" + title.slice(0, 3));
  await page.getByRole("listbox", { name: "Tabs to attach" }).getByRole("option", { name: new RegExp(title) }).click();
  await expect(page.getByRole("group", { name: "Attached tabs" }).getByText(title)).toBeVisible();
}

test("an attached tab is read and cited alongside the active page", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await attachByMention(page, "Reviews of Widget");
  await page.getByLabel("Ask about this page").fill("Is the widget good value?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log").getByText("rated 4.5 stars (Reviews of Widget)")).toBeVisible();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("Widget costs $10.");
  expect(bodies[0]).toContain("Customers rate the Widget 4.5 stars.");
});

test("typing @ suggests tabs; choosing one attaches it as a chip", async ({ page }) => {
  const { bodies } = await openPopup(page);
  const field = page.getByLabel("Ask about this page");
  await field.fill("Compare with @rev");
  await expect(page.getByRole("listbox", { name: "Tabs to attach" }).getByRole("option", { name: /Reviews of Widget/ })).toBeVisible();
  await field.press("Enter");
  await expect(page.getByRole("group", { name: "Attached tabs" }).getByText("Reviews of Widget")).toBeVisible();
  await expect(field).toHaveValue("Compare with ");
  await field.pressSequentially("it");
  await field.press("Enter");
  await expect(page.getByRole("log").getByText("Reviews of Widget).")).toBeVisible();
  expect(bodies[0]).toContain("Customers rate the Widget 4.5 stars.");
  await expect(page.getByRole("log")).not.toContainText("Shared:");
});

test("an @word that is not chosen attaches nothing", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await page.getByLabel("Ask about this page").fill("Compare with @nothing-like-this");
  await expect(page.getByRole("listbox", { name: "Tabs to attach" })).toBeHidden();
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log").getByText("Reviews of Widget).")).toBeVisible();
  expect(bodies[0]).not.toContain("Customers rate the Widget");
});

test("a removed chip detaches the tab", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await attachByMention(page, "Reviews of Widget");
  await page.getByRole("button", { name: "Remove Reviews of Widget" }).click();
  await expect(page.getByRole("group", { name: "Attached tabs" })).toBeHidden();
  await page.getByLabel("Ask about this page").fill("How much?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log").getByText("It costs $10 (Test shop)")).toBeVisible();
  expect(bodies[0]).not.toContain("Customers rate the Widget");
});

test("an untouched tab is never read", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await page.getByLabel("Ask about this page").fill("How much?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log").getByText("It costs $10 (Test shop)")).toBeVisible();
  expect(bodies[0]).not.toContain("Customers rate the Widget");
  // Nothing is listed under the answer about what was shared (owner, 2026-10-18).
  await expect(page.getByRole("log").locator(".shared")).toHaveCount(0);
  await expect(page.getByRole("log")).not.toContainText("Shared:");
});

test("a tab that cannot be read is named in the conversation, not just the status line", async ({ page }) => {
  const { bodies } = await openPopup(page, { backgroundReadFails: true });
  await attachByMention(page, "Reviews of Widget");
  await page.getByLabel("Ask about this page").fill("Price and rating?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log").getByText("Could not read: Reviews of Widget.")).toBeVisible();
  await expect(page.locator("#status")).toContainText("Cost: ");
  expect(bodies.join("")).not.toContain("4.5 stars");
});

async function prepareComparison(page: Page) {
  await page.locator("#plus").click();
  await page.getByRole("button", { name: "Compare tabs" }).click();
  const dialog = page.getByRole("dialog", { name: "Compare tabs" });
  await expect(dialog.getByRole("button", { name: "Prepare comparison" })).toBeDisabled();
  await dialog.getByLabel("Filter tabs").fill("reviews.test");
  await dialog.getByRole("checkbox", { name: /Reviews of Widget/ }).check();
  await dialog.getByRole("button", { name: "Prepare comparison" }).click();
}

test("Compare tabs keeps the draft, waits for Send and reads both sources", async ({ page }) => {
  const { bodies } = await openPopup(page);
  const field = page.getByLabel("Ask about this page");
  await field.fill("Focus on value.");
  await prepareComparison(page);
  expect(bodies).toHaveLength(0);
  await expect(field).toHaveValue(/^Compare these tabs.*\nFocus on value\.$/);
  await field.press("Enter");
  await expect(page.getByRole("log")).toContainText("rated 4.5 stars");
  expect(bodies[0]).toContain("Widget costs $10.");
  expect(bodies[0]).toContain("Customers rate the Widget");
  expect(bodies[0]).toContain("Focus on value.");
});

test("Compare tabs pauses when a selected tab is unavailable", async ({ page }) => {
  const { bodies } = await openPopup(page, { backgroundReadFails: true });
  await prepareComparison(page);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log")).toContainText("Comparison paused. Could not read Reviews of Widget");
  expect(bodies).toHaveLength(0);
  await expect(page.getByLabel("Ask about this page")).toHaveValue(/^Compare these tabs/);
});

test("a new conversation does not inherit the previous chat's tabs", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await attachByMention(page, "Reviews of Widget");
  await page.locator("#new-chat").click();
  await expect(page.locator("#attached")).toBeHidden();
  const field = page.getByLabel("Ask about this page");
  await field.fill("Summarize this page.");
  await field.press("Enter");
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).not.toContain("Customers rate the Widget");
});

test("a selected tab that navigated must be selected again", async ({ page }) => {
  const { bodies } = await openPopup(page);
  await prepareComparison(page);
  await page.evaluate(async () => {
    const api = (globalThis as unknown as { browser: { tabs: { query: (args: object) => Promise<{ url: string }[]> } } }).browser;
    const tabs = await api.tabs.query({});
    tabs[1]!.url = "https://reviews.test/other";
  });
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("log")).toContainText("Comparison paused");
  expect(bodies).toHaveLength(0);
});

test("opening Scout and ordinary typing do not enumerate unrelated tabs", async ({ page }) => {
  await openPopup(page);
  const lists = () => page.evaluate(() => (globalThis as unknown as { __lists?: number }).__lists ?? 0);
  const input = page.getByLabel("Ask about this page");
  await input.fill("How much is this?");
  expect(await lists()).toBe(0);
  await input.fill("@rev");
  await expect(page.getByRole("option", { name: /Reviews of Widget/ })).toBeVisible();
  await input.fill("@review");
  expect(await lists()).toBe(1);
});

test("foreground recovery survives a port disconnect and compares automatically", async ({ page }) => {
  const { bodies } = await openPopup(page, { backgroundReadFails: true });
  await page.getByLabel("Ask about this page").fill("Focus on value.");
  await prepareComparison(page);
  await page.getByRole("button", { name: "Send" }).click();
  const visit = page.getByRole("button", { name: "Visit tabs and compare" });
  await expect(visit).toBeVisible();
  expect(bodies).toHaveLength(0);
  await visit.click();
  await expect(page.getByRole("log")).toContainText("rated 4.5 stars");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("Focus on value.");
  expect(bodies[0]).toContain("Widget costs $10.");
  expect(bodies[0]).toContain("Customers rate the Widget");
  expect(await page.evaluate(() => (globalThis as unknown as { __switches: number[] }).__switches)).toEqual([2, 1]);
});

test("foreground recovery refuses a newly navigated tab", async ({ page }) => {
  const { bodies } = await openPopup(page, { backgroundReadFails: true });
  await prepareComparison(page);
  await page.getByRole("button", { name: "Send" }).click();
  const visit = page.getByRole("button", { name: "Visit tabs and compare" });
  await expect(visit).toBeVisible();
  await page.evaluate(async () => {
    const api = (globalThis as unknown as { browser: { tabs: { query: (args: object) => Promise<{ url: string }[]> } } }).browser;
    (await api.tabs.query({}))[1]!.url += "/different";
  });
  await visit.click();
  await expect(page.getByRole("log")).toContainText("Comparison stopped");
  expect(bodies).toHaveLength(0);
});
