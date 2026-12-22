import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// Loads the built popup (run `npm run build` first) with a stubbed `browser`
// namespace. Storage, Keychain, and permissions are in-memory fakes exposed on
// `window.__fake` so the test can assert what was deleted. No live API call.
async function openPopup(page: Page, os?: string): Promise<void> {
  await page.addInitScript((os) => {
    const data: Record<string, unknown> = {
      settings: { provider: "anthropic", model: "claude-sonnet-5-5", retention: "7" },
      // A choice made after the one-time switch to Haiku 5.5 High, so it is kept.
      modelMigration: "haiku-5-5-high",
      history: [{ at: Date.now(), question: "hi", answer: "hello" }],
      // Sharing with the providers already allowed (consent.spec.ts covers asking).
      aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } },
    };
    const keys: Record<string, string> = { anthropic: "sk-test-synthetic" };
    let origins = ["https://shop.test/*", "https://api.anthropic.com/*"];
    const fake = { data, keys, get origins() { return origins; } };
    const stub = {
      runtime: {
        sendMessage: async () => ({ ok: true }),
        sendNativeMessage: async (_app: string, m: { type: string; account: string }) => {
          if (m.type === "keychain.get") return keys[m.account] ? { ok: true, value: keys[m.account] } : { ok: true };
          if (m.type === "keychain.delete") {
            delete keys[m.account];
            return { ok: true };
          }
          return { ok: true };
        },
        onMessage: { addListener() {} },
        ...(os ? { getPlatformInfo: async () => ({ os }) } : {}),
      },
      tabs: { query: async () => [] },
      permissions: {
        request: async () => true,
        getAll: async () => ({ origins }),
        remove: async (p: { origins: string[] }) => {
          origins = origins.filter((o) => !p.origins.includes(o));
          return true;
        },
      },
      scripting: { executeScript: async () => [] },
      storage: {
        local: {
          get: async (k: string | string[]) => {
            const list = Array.isArray(k) ? k : [k];
            return Object.fromEntries(list.filter((x) => x in data).map((x) => [x, data[x]]));
          },
          set: async (items: Record<string, unknown>) => void Object.assign(data, items),
          clear: async () => {
            for (const k of Object.keys(data)) delete data[k];
          },
        },
      },
    };
    (globalThis as unknown as { browser: unknown; __fake: unknown }).browser = stub;
    (globalThis as unknown as { __fake: unknown }).__fake = fake;
  }, os);
  // No live provider calls. A test can register its own model list after this.
  await page.route("https://api.anthropic.com/**", (r) => r.fulfill({ status: 401, body: "{}" }));
  await page.route("https://api.openai.com/**", (r) => r.fulfill({ status: 401, body: "{}" }));
  await page.route("https://models.dev/api.json", (r) => r.abort());
  await withWorker(page);
  await page.goto("/popup.html");
}

const savedSettings = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __fake: { data: { settings: unknown } } }).__fake.data.settings);

test("settings save as you change them and persist provider, model, and retention", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("radio", { name: "OpenAI" }).check();
  // No OpenAI key saved: the built-in list, plus "Other model ID…".
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue("gpt-5");
  await expect(page.locator("#model-help")).toContainText("Save your OpenAI key");
  await page.getByLabel("Model", { exact: true }).selectOption({ label: "Other model ID…" });
  await page.getByLabel("Model ID").fill("gpt-test-model");
  await page.getByLabel("Model ID").press("Tab");
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue("gpt-test-model");
  await expect(page.getByLabel("Effort", { exact: true })).toBeDisabled();
  await page.getByLabel("Keep chat history").selectOption("30");
  await expect(page.locator("#settings-saved")).toHaveText("Saved.");
  await expect.poll(() => savedSettings(page)).toEqual({ provider: "openai", model: "gpt-test-model", effort: "default", retention: "30" });
});

test("model and effort dropdowns list the key's models and save the effort", async ({ page }) => {
  await openPopup(page);
  // Synthetic model list in the shape of Anthropic's GET /v1/models.
  await page.route("https://api.anthropic.com/v1/models**", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            id: "claude-opus-5-5",
            display_name: "Claude Opus 5.5",
            capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } },
          },
          { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } } } },
          { id: "claude-old-4", display_name: "Claude Old 4", capabilities: { effort: { supported: false } } },
        ],
        has_more: false,
      }),
    }),
  );
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.locator("#model-help")).toHaveText("Models your Anthropic key can use.");
  const model = page.getByLabel("Model", { exact: true });
  const effort = page.getByLabel("Effort", { exact: true });
  await expect(model.locator("option")).toHaveText(["Claude Opus 5.5", "Claude Sonnet 5.5", "Claude Old 4", "Other model ID…"]);
  await expect(effort.locator("option")).toHaveText(["Default (model decides)", "Low", "Medium", "High"]);
  await model.selectOption("claude-opus-5-5");
  await effort.selectOption("max");
  await expect.poll(() => savedSettings(page)).toEqual({ provider: "anthropic", model: "claude-opus-5-5", effort: "max", retention: "7" });
  await page.getByRole("button", { name: "Back to chat" }).click();
  await expect(page.locator("#model-pill")).toHaveText("Opus 5.5");
  await expect(page.locator("#model-pill")).toHaveAttribute("aria-label", "Opus 5.5, Max effort, change model or effort");
  // A model without effort control resets the effort to Default.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Model", { exact: true }).selectOption("claude-old-4");
  await expect(effort).toBeDisabled();
  await expect(page.locator("#effort-help")).toHaveText("This model has no effort setting.");
  await expect.poll(() => savedSettings(page)).toEqual({ provider: "anthropic", model: "claude-old-4", effort: "default", retention: "7" });
});

test("site access lists granted origins and can remove one", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByText("https://shop.test/*")).toBeVisible();
  await expect(page.getByText("api.anthropic.com")).toHaveCount(0);
  await page.getByRole("button", { name: "Remove access to https://shop.test/*" }).click();
  await expect(page.getByText("No sites granted.")).toBeVisible();
});

test("Delete all data needs a confirm, then clears storage, Keychain, and site access", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Delete all data" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  const untouched = await page.evaluate(() => Object.keys((globalThis as unknown as { __fake: { data: object } }).__fake.data));
  expect(untouched).toContain("settings");
  expect(untouched).toContain("aiConsent");
  await page.getByRole("button", { name: "Delete all data" }).click();
  await page.getByRole("button", { name: "Yes, delete all data" }).click();
  await expect(page.locator("#delete-result")).toHaveText("Deleted your API keys, settings, and history from this device.");
  const after = await page.evaluate(() => {
    const f = (globalThis as unknown as { __fake: { data: object; keys: object; origins: string[] } }).__fake;
    return { data: Object.keys(f.data), keys: Object.keys(f.keys), origins: f.origins };
  });
  expect(after.data).toEqual([]);
  expect(after.keys).toEqual([]);
  // Permission to share with AI providers goes too, so the next request asks again.
  await expect(page.locator("#consent-list")).toContainText("Anthropic: not allowed");
  await expect(page.locator("#consent-list")).toContainText("OpenAI: not allowed");
  expect(after.origins).toEqual(["https://api.anthropic.com/*"]);
});

test("settings links to the published privacy policy, with no drafts", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const link = page.getByRole("link", { name: "Privacy policy" });
  await link.focus();
  await expect(link).toBeFocused();
  await expect(link).toHaveAttribute("href", "https://rarecreatures.app/apps/scout/privacy/");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(page.getByRole("link", { name: /Terms of service/ })).toHaveCount(0);
  await expect(page.getByText(/draft/i)).toHaveCount(0);
});

// iOS opens a <select>'s picker as soon as it gets focus (seen in T018), so
// opening Settings must focus the heading, not the provider select.
test("opening Settings focuses its heading, not a provider control", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 2 })).toBeFocused();
  for (const name of ["Anthropic", "OpenAI"]) await expect(page.getByRole("radio", { name })).not.toBeFocused();
});

test("Settings ends at Delete all data: neither the panel nor the page scrolls on into empty space", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const sizes = await page.evaluate(() => {
    const body = document.querySelector("#settings-view .body") as HTMLElement;
    const last = body.lastElementChild as HTMLElement;
    const style = getComputedStyle(body);
    return {
      page: document.documentElement.scrollHeight,
      viewport: innerHeight,
      scroll: body.scrollHeight,
      end: last.offsetTop + last.offsetHeight + parseFloat(style.paddingBottom),
    };
  });
  expect(sizes.page).toBeLessThanOrEqual(sizes.viewport);
  expect(sizes.scroll).toBeLessThanOrEqual(Math.ceil(sizes.end) + 1);
});

test("Button on webpages is offered on iPhone and iPad, and not on Mac", async ({ page }) => {
  await openPopup(page, "mac");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Toolbar button" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Button on webpages" })).toBeHidden();
  await expect(page.getByText("turn on Button on webpages")).toBeHidden();
  await expect(page.getByText("Control-Shift-S on Mac opens and closes Scout")).toBeVisible();
});

test("Button on webpages shows on iPhone and iPad", async ({ page }) => {
  await openPopup(page, "ios");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Button on webpages" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Show a Scout button on the edge of webpages" })).toBeVisible();
});

test("Settings has no Activity section", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Permissions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Activity" })).toHaveCount(0);
});

test("mobile Scout limit persists and custom rates follow the selected model", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await openPopup(page, "ios");
  await page.getByRole("button", { name: "Settings" }).click();
  const limit = page.getByLabel("Limit per task (USD)");
  const status = page.locator("#task-spending-status");
  const input = page.getByLabel("Input (USD)");
  const output = page.getByLabel("Output (USD)");
  await expect(limit).toHaveValue("1");
  await expect(input).toBeHidden();
  await limit.fill("0,45");
  await limit.blur();
  await expect(status).toHaveText("Task limit saved.");
  await limit.fill("0");
  await limit.blur();
  await expect(status).toContainText("Previous values still apply.");
  await expect(limit).toHaveValue("0.45");
  const model = page.getByLabel("Model", { exact: true });
  await model.selectOption({ label: "Other model ID…" });
  const id = page.getByLabel("Model ID");
  await id.fill("custom-test");
  await id.blur();
  await expect(limit).toHaveValue("0.45");
  await input.fill("0.75");
  await output.fill("4");
  await output.blur();
  await expect(status).toHaveText("Model prices updated.");
  await model.selectOption("claude-sonnet-5-5");
  await expect(input).toBeHidden();
  await model.selectOption("custom-test");
  await expect(input).toHaveValue("0.75");
  await expect(output).toHaveValue("4");
  expect(await page.locator("#task-rates").evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
});

test("new models use public rates and allow a manual override", async ({ page }) => {
  await openPopup(page);
  let requests = 0;
  await page.route("https://models.dev/api.json", route => {
    requests++;
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: {
      anthropic: { models: { "claude-next": { id: "claude-next", cost: { input: 3, output: 12 } } } },
    } });
  });
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Model", { exact: true }).selectOption({ label: "Other model ID…" });
  await page.getByLabel("Model ID").fill("claude-next");
  await page.getByLabel("Model ID").blur();
  const help = page.locator("#task-price-help");
  await expect(help).toContainText("$3 input, $12 output");
  const input = page.getByLabel("Input (USD)");
  const output = page.getByLabel("Output (USD)");
  await input.fill("2");
  await output.fill("9");
  await output.blur();
  await expect(help).toContainText("Using your prices");
  await input.clear();
  await output.clear();
  await output.blur();
  await expect(help).toContainText("$3 input, $12 output");
  expect(requests).toBe(1);
});
