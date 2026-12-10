import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// Debug-build diagnostics: an error offers "Copy diagnostics"; the copied
// report is the "Actual behavior" block and never contains the key, page
// text, or (unless opted in) the question. Stubbed browser APIs, mocked
// provider, synthetic data only.
const KEY = "sk-test-synthetic-DIAG-123456";
const PAGE = { url: "https://shop.test/cart?session=abc", title: "Test shop", text: "SECRET-PAGE-TEXT Widget costs $10." };

async function openPopup(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, pageData }) => {
      // Sharing with the provider already allowed (consent.spec.ts covers asking).
      const listeners: Array<(c: Record<string, { newValue?: unknown }>, area: string) => void> = [];
      const data: Record<string, unknown> = { aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } } };
      (globalThis as unknown as { browser: unknown }).browser = {
        runtime: {
          sendMessage: async () => ({ ok: true }),
          sendNativeMessage: async (_app: string, m: { type: string }) =>
            m.type === "keychain.get" ? { ok: true, value: key } : { ok: true },
          onMessage: { addListener() {} },
        },
        tabs: { query: async () => [{ id: 1, url: pageData.url, title: pageData.title, active: true }] },
        permissions: { request: async () => true, getAll: async () => ({ origins: [] }), remove: async () => true },
        scripting: { executeScript: async () => [{ result: pageData }] },
        storage: {
          // The panel keeps uncaught errors current from storage changes.
          onChanged: { addListener: (l: (c: Record<string, { newValue?: unknown }>, area: string) => void) => listeners.push(l) },
          local: {
            get: async (k: string | string[]) => {
              const list = Array.isArray(k) ? k : [k];
              return JSON.parse(JSON.stringify(Object.fromEntries(list.filter((x) => x in data).map((x) => [x, data[x]]))));
            },
            set: async (items: Record<string, unknown>) => {
              Object.assign(data, JSON.parse(JSON.stringify(items)));
              const changes = Object.fromEntries(Object.keys(items).map((k) => [k, { newValue: JSON.parse(JSON.stringify(items[k])) }]));
              for (const l of listeners) l(changes, "local");
            },
            clear: async () => {
              for (const k of Object.keys(data)) delete data[k];
            },
          },
        },
      };
      // Capture clipboard writes instead of touching the real clipboard.
      const w = window as unknown as { __copied?: string };
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (t: string) => void (w.__copied = t) },
        configurable: true,
      });
    },
    { key: KEY, pageData: PAGE },
  );
  await page.route("**/popup.html", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("https://api.anthropic.com/**", (r) => r.fulfill({ status: 401, body: "{}" }));
  await withWorker(page);
  await page.goto("/popup.html");
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
}

const copied = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");

test("an error offers Copy diagnostics and the report is the Actual behavior", async ({ page }) => {
  await openPopup(page);
  // About the page, so it is read (since #83, 3bc6830, a general question is sent without it: src/chat/intent.ts).
  await page.getByLabel("Ask about this page").fill("What does the widget on this page cost?");
  await page.getByRole("button", { name: "Send" }).click();
  const err = page.getByRole("log").locator(".msg.error", { hasText: "The API key was rejected." });
  await expect(err).toBeVisible();
  await err.getByRole("button", { name: "Copy diagnostics" }).click();
  await expect(page.locator("#status")).toHaveText(/Diagnostics copied/);

  const report = await copied(page);
  expect(report).toContain("## Scout AI Assistant diagnostics — Actual behavior");
  expect(report).toMatch(/- Run: ask \(#\d+\)/);
  expect(report).toContain("- Provider: anthropic / claude-haiku-5-5");
  expect(report).toContain("- Page: shop.test");
  expect(report).toContain('- Outcome: error — "The API key was rejected.');
  expect(report).toContain("page:read ok");
  expect(report).toContain("model:start");
  expect(report).toContain("- Question: not recorded");
  // Never in a report:
  expect(report).not.toContain(KEY);
  expect(report).not.toContain("SECRET-PAGE-TEXT");
  expect(report).not.toContain("session=abc");
  expect(report).not.toContain("What does the widget on this page cost?");
});

// Owner request 2026-11-08: Settings has "Send Debug Logs to support@rarecreatures.app" with a note field
// instead of the debug-log controls; it opens a draft in the user's email app.
test("Send Debug Logs opens an email to support with the note and the debug log", async ({ page }) => {
  await openPopup(page);
  await page.evaluate(() => {
    window.open = ((u: string) => void ((window as unknown as { __opened?: string }).__opened = u)) as unknown as typeof window.open;
  });
  await page.getByLabel("Ask about this page").fill("What does the widget cost?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("The API key was rejected.")).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Send Debug Logs to support@rarecreatures.app" })).toBeVisible();
  const send = page.getByRole("button", { name: "Send Debug Logs" });
  await expect(send).toBeDisabled();
  await page.getByLabel("What went wrong?").fill("The answer never arrives.");
  await send.click();
  await expect(page.locator("#diag-status")).toHaveText(/Your email app is opening/);

  const url = await page.evaluate(() => (window as unknown as { __opened?: string }).__opened ?? "");
  expect(url.startsWith("mailto:support@rarecreatures.app?subject=")).toBe(true);
  const body = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("body") ?? "";
  expect(body.startsWith("The answer never arrives.\n\n## Scout AI Assistant diagnostics — Actual behavior")).toBe(true);
  expect(body).toContain('- Outcome: error — "The API key was rejected.');
  expect(body).not.toContain(KEY);
  expect(body).not.toContain("SECRET-PAGE-TEXT");
  expect(body).not.toContain("What does the widget cost?");
  expect(await copied(page)).toBe(body);
  await expect(page.getByLabel("What went wrong?")).toHaveValue("");
  await expect(send).toBeDisabled();
});

test("the old debug-log controls are gone from Settings", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Send Debug Logs to support@rarecreatures.app" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Diagnostics" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Clear diagnostics" })).toHaveCount(0);
  await expect(page.getByLabel("Also record the question I type")).toHaveCount(0);
});

// Owner request 2026-10-24: one tap from the + menu copies the whole debug
// log: every run's steps, uncaught errors, and the setup.
test("the + menu copies the full debug log with unexpected errors and setup", async ({ page }) => {
  await openPopup(page);
  await page.getByLabel("Ask about this page").fill("What does the widget cost?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("The API key was rejected.")).toBeVisible();
  // An uncaught error in the panel lands in the log.
  await page.evaluate(() => setTimeout(() => {
    throw new TypeError("synthetic-crash " + "sk-ant-api03-SYNTHETICKEY99");
  }));
  await page.evaluate(() => void Promise.reject(new Error("synthetic-rejection")));
  await expect.poll(() => page.evaluate(async () => {
    const got = await (globalThis as unknown as { browser: { storage: { local: { get(k: string): Promise<Record<string, unknown>> } } } }).browser.storage.local.get("diagnosticsCrashes");
    return JSON.stringify(got.diagnosticsCrashes ?? []);
  })).toContain("synthetic-rejection");

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Copy debug log" }).click();
  await expect(page.locator("#status")).toHaveText(/Diagnostics copied/);
  await expect(page.locator("#plus-menu")).toBeHidden();

  const report = await copied(page);
  expect(report).toContain("## Scout AI Assistant diagnostics — Actual behavior");
  expect(report).toContain("### Unexpected errors");
  // withWorker runs the worker in this page too, so either may record it.
  expect(report).toMatch(/(panel|worker): TypeError: synthetic-crash \[key\]/);
  expect(report).toContain("synthetic-rejection");
  expect(report).toContain("### Setup");
  expect(report).toContain("- Settings: anthropic / claude-haiku-5-5");
  expect(report).toContain("- Keys saved: Anthropic yes");
  expect(report).toContain("- Page: shop.test");
  expect(report).not.toContain("SYNTHETICKEY99");
  expect(report).not.toContain(KEY);
  expect(report).not.toContain("SECRET-PAGE-TEXT");
});

test("when the clipboard is refused the log is shown selected to copy by hand", async ({ page }) => {
  await openPopup(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => Promise.reject(new Error("NotAllowedError")) }, configurable: true });
    document.execCommand = () => false;
  });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Copy debug log" }).click();
  await expect(page.locator("#status")).toHaveText(/Could not copy automatically/);
  const box = page.getByLabel("Diagnostics report to copy");
  await expect(box).toBeVisible();
  await expect(box).toHaveValue(/## Scout AI Assistant diagnostics/);
});
