import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// T021–T026: chat-first popup. Stubbed browser APIs, in-memory Keychain and
// storage, provider mocked at the network layer. Synthetic data only.
const PAGE = { url: "https://shop.test/a", title: "Test shop", text: "Widget costs $10." };
const GOOD_KEY = "sk-ant-test-synthetic-GOODKEY-0000";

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

async function openPopup(
  page: Page,
  opts: { keys?: Record<string, string>; data?: Record<string, unknown>; pageData?: typeof PAGE & { favIconUrl?: string }; path?: string; tabFetch?: Record<string, { status: number; text: string }>; igRead?: unknown } = {},
): Promise<void> {
  await page.addInitScript(
    ({ keys, data, pageData, tabFetch, igRead }) => {
      const g = globalThis as unknown as Record<string, unknown>;
      // Survive reloads inside one test (simulates reopening the popup).
      const store = (g.sessionStorage as Storage).getItem("__fake");
      const fake = store ? JSON.parse(store) : { keys, data };
      const save = () => (g.sessionStorage as Storage).setItem("__fake", JSON.stringify(fake));
      save();
      g.__fake = fake;
      g.browser = {
        runtime: {
          sendMessage: async () => ({ ok: true }),
          sendNativeMessage: async (_app: string, m: { type: string; account: string; value?: string }) => {
            if (m.type === "keychain.get") return fake.keys[m.account] ? { ok: true, value: fake.keys[m.account] } : { ok: true };
            if (m.type === "keychain.set") { fake.keys[m.account] = m.value; save(); return { ok: true }; }
            if (m.type === "keychain.delete") { delete fake.keys[m.account]; save(); return { ok: true }; }
            return { ok: true };
          },
          onMessage: { addListener() {} },
        },
        tabs: {
          query: async () => [{ id: 1, url: pageData.url, title: pageData.title, active: true, favIconUrl: (pageData as { favIconUrl?: string }).favIconUrl }],
          create: async (p: { url: string }) => {
            g.__created = [...((g.__created as string[] | undefined) ?? []), p.url];
            return { id: 2, url: p.url };
          },
        },
        permissions: { request: async () => true, getAll: async () => ({ origins: [] }), remove: async () => true },
        scripting: {
          executeScript: async (inj: { args?: unknown[] }) => {
            const a = inj.args ?? [];
            // The YouTube reader's in-tab fetch (src/context/youtube.ts pageFetch): synthetic captions.
            if (typeof a[0] === "string" && a[0].startsWith("/")) {
              const hit = Object.keys(tabFetch ?? {}).find((k) => (a[0] as string).startsWith(k));
              return [{ result: hit ? tabFetch![hit] : { status: 404, text: "" } }];
            }
            // The Instagram reader (src/context/instagram.ts readInstagram): a synthetic read.
            if (a.length === 1 && a[0] && typeof a[0] === "object" && "maxImages" in (a[0] as object)) return [{ result: igRead ?? null }];
            // seekVideo(id, seconds): this fake tab has no video player.
            if (a.length === 2 && typeof a[1] === "number") {
              g.__seeks = [...((g.__seeks as unknown[] | undefined) ?? []), a];
              return [{ result: false }];
            }
            g.__reads = ((g.__reads as number | undefined) ?? 0) + 1;
            return [{ result: pageData }];
          },
        },
        storage: {
          local: {
            get: async (k: string | string[]) => {
              const list = Array.isArray(k) ? k : [k];
              return JSON.parse(JSON.stringify(Object.fromEntries(list.filter((x) => x in fake.data).map((x) => [x, fake.data[x]]))));
            },
            set: async (items: Record<string, unknown>) => { Object.assign(fake.data, JSON.parse(JSON.stringify(items))); save(); },
            clear: async () => { fake.data = {}; save(); },
          },
        },
      };
    },
    // Sharing with the providers already allowed (consent.spec.ts covers asking).
    { keys: opts.keys ?? {}, data: { aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } }, ...(opts.data ?? {}) }, pageData: opts.pageData ?? PAGE, tabFetch: opts.tabFetch ?? {}, igRead: opts.igRead ?? null },
  );
  await page.route("**/popup.html*", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("**/icons/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: "" }));
  await page.route("https://api.anthropic.com/v1/models**", (r) =>
    r.fulfill({ status: r.request().headers()["x-api-key"] === GOOD_KEY ? 200 : 401, body: "{}" }),
  );
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("The widget costs **$10**.") }),
  );
  await withWorker(page);
  await page.goto(opts.path ?? "/popup.html");
}

test("no key: Add API key opens Settings at the key field; a bad key is explained; a good key is saved to the Keychain only", async ({ page }) => {
  await openPopup(page);
  await page.getByRole("button", { name: "Add API key" }).click();
  const field = page.getByLabel("Anthropic API key");
  await expect(field).toBeFocused();

  await field.fill("not-a-key");
  await page.getByRole("button", { name: "Test and save" }).click();
  await expect(page.locator("#key-error")).toHaveText("That doesn't look like an Anthropic key. Anthropic keys start with sk-ant-.");
  await expect(field).toHaveAttribute("aria-invalid", "true");

  await field.fill("sk-ant-test-synthetic-WRONGKEY-000");
  await page.getByRole("button", { name: "Test and save" }).click();
  await expect(page.locator("#key-error")).toContainText("Anthropic rejected this key.");

  await field.fill(GOOD_KEY);
  await page.getByRole("button", { name: "Test and save" }).click();
  await expect(page.locator("#key-status")).toHaveText("Anthropic key works and is saved in your Keychain.");
  await expect(field).toHaveValue("");
  const fake = await page.evaluate(() => (globalThis as unknown as { __fake: { keys: object; data: object } }).__fake);
  expect(fake.keys).toEqual({ anthropic: GOOD_KEY });
  expect(JSON.stringify(fake.data)).not.toContain(GOOD_KEY);

  // The first key is the end of setup: Scout goes back to the chat and says the key works (UX plan, 2026-10-25).
  await expect(page.getByLabel("Ask about this page")).toBeVisible();
  await expect(page.getByText("Your key works.")).toBeVisible();
  await expect(page.locator("#page-actions")).toBeVisible();
  // No "Ready. Using …" line: the line under the conversation is only for cost.
  await expect(page.locator("#status")).toHaveText("");
  await page.getByRole("button", { name: "Summarize this page" }).click();
  await expect(page.getByText("Your key works.")).toBeHidden();
});

test("Scout mode shows a bold chip and switches the send action", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await expect(page.locator("#mode-chip")).toBeHidden();
  await page.getByRole("radio", { name: "Scout" }).check();
  await expect(page.locator("#mode-chip")).toBeVisible();
  await expect(page.locator("#mode-chip span")).toHaveText("Scout mode");
  expect(await page.locator("#mode-chip").evaluate((n) => getComputedStyle(n).fontWeight)).toBe("700");
  // No color, like the mode switch icons (owner item 11): the chip and its icon use the plain text color.
  const colors = await page.locator("#mode-chip").evaluate((n) => [getComputedStyle(n).color, getComputedStyle(document.body).color, getComputedStyle(n.querySelector("svg")!).stroke]);
  expect(colors[0]).toBe(colors[1]);
  expect(colors[2]).toBe(colors[0]);
  await expect(page.getByRole("button", { name: "Start task" })).toBeVisible();
  await expect(page.getByLabel("Ask about this page")).toHaveAttribute("placeholder", "Tell Scout what to do");
  await page.getByRole("button", { name: "Back to Chat mode" }).click();
  await expect(page.locator("#mode-chip")).toBeHidden();
  await expect(page.getByRole("radio", { name: "Chat" })).toBeChecked();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
});

test("the conversation is saved and comes back when the popup reopens; New chat starts fresh", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await page.getByLabel("Ask about this page").fill("How much is the widget?");
  await page.getByLabel("Ask about this page").press("Enter");
  await expect(page.getByRole("log").getByText("The widget costs")).toBeVisible();
  // One cost line for the run: 20 tokens in, 5 out on Claude Sonnet 5.5.
  await expect(page.locator("#status")).toHaveText("Cost: <$0.0001");

  await page.reload();
  const log = page.getByRole("log");
  await expect(log.getByText("How much is the widget?")).toBeVisible();
  await expect(log.getByText("The widget costs")).toBeVisible();

  const tabState = () => page.evaluate(() => JSON.stringify((globalThis as unknown as { __fake: { data: { tabState?: unknown } } }).__fake.data.tabState));
  const before = await tabState();
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(log.getByText("How much is the widget?")).toHaveCount(0);
  await expect(page.locator("#page-actions")).toBeVisible();
  // The new chat is saved in the background; a reload before that save lands shows the old chat, as closing the panel at that instant would.
  await expect.poll(tabState).not.toBe(before);
  await page.reload();
  await expect(page.getByRole("log").getByText("How much is the widget?")).toHaveCount(0);
});

test("on a shopping site the composer lists store actions with the store's icon above the field, until the chat starts", async ({ page }) => {
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    pageData: { url: "https://www.amazon.com/dp/B000TEST", title: "Synthetic widget", text: "Widget costs $10. 4.5 stars from 12 reviews.", favIconUrl: "data:image/png;base64,AA==" },
  });
  const list = page.getByRole("list", { name: "Suggestions for Amazon" });
  await expect(list.getByRole("button").first()).toBeVisible();
  await expect(list.getByRole("button")).toHaveText(["Compare prices", "Find similar", "Reviews"]);
  // Directly above the question field.
  await expect(page.locator("#page-actions > #site-suggestions")).toHaveCount(1);
  const listBox = await page.locator("#page-actions").boundingBox();
  const fieldBox = await page.getByLabel("Ask about this page").boundingBox();
  expect(listBox!.y + listBox!.height).toBeLessThanOrEqual(fieldBox!.y);
  // The favicon request fails, so the site label falls back to the letter tile.
  await expect(page.locator("#page-site .site-icon.tile")).toHaveCount(1);
  await expect(page.locator("#page-site .site-icon.tile").first()).toHaveAttribute("data-letter", "A");
  await expect(page.getByRole("button", { name: "Explain the key points" })).toBeHidden();

  await list.getByRole("button", { name: "Summarize product reviews" }).click();
  await expect(page.getByRole("log").getByText("Summarize the customer reviews for the product on this page")).toBeVisible();
  await expect(page.getByRole("log").getByText("The widget costs")).toBeVisible();
  await expect(list).toBeHidden();
});

test("the store's own icon shows when it loads", async ({ page }) => {
  // Safari's favicon for the tab (this sandbox's browser cannot reach real store hosts, even routed).
  const icon = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    pageData: { url: "https://www.target.com/p/widget", title: "Widget", text: "Widget $10.", favIconUrl: icon },
  });
  await expect(page.getByRole("list", { name: "Suggestions for Target" }).getByRole("button")).toHaveCount(3);
  await expect(page.locator("#page-site img.site-icon")).toHaveCount(1);
  await expect(page.locator("#page-site img.site-icon").first()).toHaveAttribute("src", icon);
  await expect(page.locator("#page-site .site-icon.tile")).toHaveCount(0);
});

test("on a YouTube video Scout reads the captions, offers video starters, and [m:ss] times jump the video", async ({ page }) => {
  const ID = "aaaaaaaaaaa";
  const player = {
    videoDetails: { title: "Synthetic talk", author: "Test Channel", lengthSeconds: "754", shortDescription: "A synthetic talk." },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://www.youtube.com/api/timedtext?v=" + ID + "&lang=en", languageCode: "en", name: { simpleText: "English" } }] } },
  };
  const json3 = JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: "Welcome to the synthetic talk." }] }, { tStartMs: 245000, segs: [{ utf8: "Setup takes two steps." }] }] });
  let sent = "";
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    pageData: { url: "https://www.youtube.com/watch?v=" + ID, title: "Synthetic talk - YouTube", text: "Comments and recommended videos." },
    tabFetch: {
      "/watch": { status: 200, text: "<script>var ytInitialPlayerResponse = " + JSON.stringify(player) + ";</script>" },
      "/api/timedtext": { status: 200, text: json3 },
    },
  });
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    sent = r.request().postData() ?? "";
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("Setup is quick [4:05].\n\n- It opens with a welcome [0:00]") });
  });
  const list = page.getByRole("list", { name: "Suggestions for YouTube" });
  await expect(list.getByRole("button")).toHaveText(["Timestamps", "Video summary", "Worth watching?", "Write a post"]);
  await expect(page.getByRole("button", { name: "Explain the key points" })).toBeHidden();

  await list.getByRole("button", { name: "Key points with timestamps" }).click();
  const log = page.getByRole("log");
  await expect(log.locator(".msg.user")).toHaveText("Key points with timestamps");
  const time = log.getByRole("link", { name: "Play from 4:05" });
  await expect(time).toHaveAttribute("href", "https://www.youtube.com/watch?v=" + ID + "&t=245s");
  await expect(log.locator("a.ts")).toHaveText(["4:05", "0:00"]);
  // The model read the captions, with their times, not the page's comments.
  expect(sent).toContain("[4:05] Setup takes two steps.");
  expect(sent).toContain("Channel: Test Channel");
  expect(sent).not.toContain("recommended videos");

  // This fake tab has no player, so the time opens the video there instead.
  await time.click();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __created?: string[] }).__created ?? [])).toEqual(["https://www.youtube.com/watch?v=" + ID + "&t=245s"]);
  expect(await page.evaluate(() => (globalThis as unknown as { __seeks?: unknown[] }).__seeks)).toEqual([[ID, 245]]);
});

test("on an Instagram reel Scout offers post starters and sends the post's frames with what Instagram says about it", async ({ page }) => {
  const FRAME = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
  let sent = "";
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    pageData: { url: "https://www.instagram.com/reel/C9synthetic/", title: "Instagram", text: "Home Explore Reels Messages" },
    igRead: {
      url: "https://www.instagram.com/reel/C9synthetic/",
      title: "Instagram",
      media: "video",
      author: "trailcook",
      caption: "One-pan camp breakfast in 10 minutes #camping",
      hashtags: ["#camping"],
      alts: [],
      duration: 12,
      current: 3,
      paused: false,
      muted: true,
      subtitles: [],
      around: "trailcook\n1,204 likes",
      images: [{ mediaType: "image/jpeg", data: FRAME, width: 1, height: 1, label: "Video frame at 0:03 of 0:12 (what the user is seeing now)" }],
      blocked: false,
    },
  });
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    sent = r.request().postData() ?? "";
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse("A camp breakfast reel by @trailcook.") });
  });
  const list = page.getByRole("list", { name: "Suggestions for Instagram" });
  await expect(list.getByRole("button")).toHaveText(["Summarize", "What happens?", "Is it true?", "Find products"]);
  await list.getByRole("button", { name: "Summarize this post" }).click();
  const log = page.getByRole("log");
  await expect(log.locator(".msg.user")).toHaveText("Summarize this post");
  await expect(log.locator(".msg.assistant").last()).toContainText("A camp breakfast reel");
  const body = JSON.parse(sent) as { messages: Array<{ content: unknown }> };
  const last = JSON.stringify(body.messages[body.messages.length - 1]);
  expect(last).toContain("Instagram reel");
  expect(last).toContain("Account: @trailcook");
  expect(last).toContain("Picture 1: Video frame at 0:03 of 0:12");
  expect(last).toContain('"type":"image"');
  expect(last).toContain(FRAME);
  // The page's navigation text is replaced by the post.
  expect(last).not.toContain("Home Explore Reels Messages");
});

test("Summarize on a YouTube video gives takeaways with headings, and time ranges jump the video to their start", async ({ page }) => {
  const ID = "bbbbbbbbbbb";
  const player = {
    videoDetails: { title: "Synthetic lecture", author: "Test Channel", lengthSeconds: "900", shortDescription: "A synthetic lecture." },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://www.youtube.com/api/timedtext?v=" + ID + "&lang=en", languageCode: "en", name: { simpleText: "English" } }] } },
  };
  const json3 = JSON.stringify({ events: [{ tStartMs: 91000, segs: [{ utf8: "The idea starts with practice." }] }, { tStartMs: 287000, segs: [{ utf8: "Two words matter." }] }] });
  const answer = [
    "The video's central takeaway: ideas grow out of practice. It builds the case step by step.",
    "",
    "### Key takeaways",
    "",
    "1. **The idea grew out of practice.**",
    "   The video argues people acted first and explained later. [1:31–3:22]",
    "",
    "2. **Two words carry the argument.**",
    "   It defines each word, then returns to them near the end. [4:47–6:16; 8:15–10:00]",
    "",
    "### Why it matters",
    "",
    "The closing argument ties the idea to everyday life. [12:53–14:51]",
  ].join("\n");
  let sent = "";
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    pageData: { url: "https://www.youtube.com/watch?v=" + ID, title: "Synthetic lecture - YouTube", text: "Comments." },
    tabFetch: {
      "/watch": { status: 200, text: "<script>var ytInitialPlayerResponse = " + JSON.stringify(player) + ";</script>" },
      "/api/timedtext": { status: 200, text: json3 },
    },
  });
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    sent = r.request().postData() ?? "";
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: sse(answer) });
  });
  await page.getByRole("list", { name: "Suggestions for YouTube" }).getByRole("button", { name: "Summarize the video" }).click();
  const log = page.getByRole("log");
  await expect(log.locator(".msg.user")).toHaveText("Summarize the video");
  expect(sent).toContain("Key takeaways");
  // One numbered list, each heading on its own line above its explanation.
  // The answer types out, so wait for its last chip first.
  await expect(log.locator("a.ts")).toHaveText(["1:31–3:22", "4:47–6:16", "8:15–10:00", "12:53–14:51"], { timeout: 20_000 });
  await expect(log.locator(".msg > ol > li")).toHaveCount(2);
  await expect(log.locator(".msg > ol > li").first().locator("strong + br")).toHaveCount(1);
  await expect(log.getByRole("heading", { name: "Why it matters" })).toBeVisible();
  const range = log.locator("a.ts").nth(1);
  await expect(range).toHaveAttribute("href", "https://www.youtube.com/watch?v=" + ID + "&t=287s");
  await range.click();
  expect(await page.evaluate(() => (globalThis as unknown as { __seeks?: unknown[] }).__seeks)).toEqual([[ID, 287]]);
});

test("a page that is not a known store keeps the starters", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await expect(page.getByRole("button", { name: "Explain the key points" })).toBeVisible();
  await expect(page.locator("#site-suggestions")).toBeHidden();
});

test("the + menu opens by keyboard, Escape closes it and returns focus", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const plus = page.getByRole("button", { name: "More actions" });
  await plus.focus();
  await page.keyboard.press("Enter");
  await expect(plus).toHaveAttribute("aria-expanded", "true");
  // The first item takes focus: Add image (2026-11-02), then Find coupons.
  await expect(page.getByRole("button", { name: "Add image" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Find coupons" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Find coupons" })).toBeHidden();
  await expect(plus).toBeFocused();
  await expect(plus).toHaveAttribute("aria-expanded", "false");
});

const savedSettings = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __fake: { data: { settings: unknown } } }).__fake.data.settings);

test("the model pill opens the Models sheet: picking a model or effort saves it and Settings stays closed", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const pill = page.locator("#model-pill");
  // Default for a new install: Haiku 5.5 at High.
  await expect(pill).toHaveText("Haiku 5.5");
  await expect(pill).toHaveAttribute("aria-label", "Haiku 5.5, High effort, change model or effort");
  await expect(pill).toHaveAttribute("aria-haspopup", "dialog");
  await pill.click();
  const sheet = page.getByRole("dialog", { name: "Models" });
  await expect(sheet).toBeVisible();
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  const models = sheet.getByRole("radiogroup", { name: "Models" });
  const haiku = models.getByRole("radio", { name: "Claude Haiku 5.5" });
  await expect(haiku).toHaveAttribute("aria-checked", "true");
  await expect(haiku).toBeFocused();
  // Only the provider with a saved key is listed.
  await expect(models.getByRole("radio", { name: "GPT-5" })).toHaveCount(0);
  await expect(sheet.locator("#model-menu-note")).toHaveText("Showing models for your Anthropic API key. Add keys in Settings.");
  // The sheet covers the panel.
  const box = (await sheet.boundingBox())!;
  expect(box.y).toBe(0);
  expect(box.height).toBeGreaterThan(500);

  await models.getByRole("radio", { name: "Claude Opus 5.5" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.locator("#settings-view")).toBeHidden();
  await expect(pill).toBeFocused();
  await expect(pill).toHaveText("Opus 5.5");
  await expect(pill).toHaveAttribute("aria-label", "Opus 5.5, High effort, change model or effort");
  await expect(page.locator("#status")).toHaveText("");
  await expect.poll(() => savedSettings(page)).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", effort: "high" });

  await pill.click();
  await sheet.getByRole("radiogroup", { name: "Effort levels" }).getByRole("radio", { name: "Low", exact: true }).click();
  await expect(pill).toHaveText("Opus 5.5");
  await expect(pill).toHaveAttribute("aria-label", "Opus 5.5, Low effort, change model or effort");
  await expect.poll(() => savedSettings(page)).toMatchObject({ model: "claude-opus-5-5", effort: "low" });

  // Close changes nothing.
  await pill.click();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => savedSettings(page)).toMatchObject({ model: "claude-opus-5-5", effort: "low" });
});

test("the Models sheet lists every provider with a saved key, and picking another provider's model switches to it", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY, openai: "sk-test-synthetic-openai" } });
  await page.locator("#model-pill").click();
  const models = page.getByRole("dialog", { name: "Models" }).getByRole("radiogroup", { name: "Models" });
  await expect(models.getByRole("radio", { name: "Claude Haiku 5.5" })).toBeVisible();
  await expect(page.locator("#model-menu-note")).toHaveText("Showing models for your Anthropic and OpenAI API keys. Add keys in Settings.");
  await models.getByRole("radio", { name: "GPT-5" }).click();
  await expect(page.locator("#model-pill")).toHaveText("GPT-5");
  await expect(page.locator("#model-pill")).toHaveAttribute("aria-label", "GPT-5, High effort, change model or effort");
  await expect.poll(() => savedSettings(page)).toMatchObject({ provider: "openai", model: "gpt-5", effort: "high" });
});

test("the Models sheet works by keyboard: arrows move, Enter picks, Escape closes and returns focus", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const pill = page.locator("#model-pill");
  const sheet = page.getByRole("dialog", { name: "Models" });
  await pill.focus();
  await page.keyboard.press("ArrowDown");
  await expect(sheet.getByRole("radio", { name: "Claude Haiku 5.5" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(sheet.getByRole("radio", { name: "Claude Fable 5.2" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(pill).toBeFocused();
  await expect.poll(() => savedSettings(page)).toBeUndefined();

  await page.keyboard.press("Enter");
  await expect(sheet).toBeVisible();
  await page.keyboard.press("End");
  await expect(sheet.getByRole("radio", { name: "Max" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sheet).toBeHidden();
  await expect(pill).toHaveText("Haiku 5.5");
  await expect(pill).toHaveAttribute("aria-label", "Haiku 5.5, Max effort, change model or effort");
  await expect.poll(() => savedSettings(page)).toMatchObject({ model: "claude-haiku-5-5", effort: "max" });
});

test("the mode switch stays on one line beside the model pill when the popup first opens", async ({ page }) => {
  await openPopup(page, {
    keys: { anthropic: GOOD_KEY },
    data: { settings: { provider: "anthropic", model: "claude-opus-5-5", effort: "medium", retention: "7" }, modelMigration: "haiku-5-5-high" },
  });
  await expect(page.locator("#model-pill")).toHaveText("Opus 5.5");
  await expect(page.locator("#model-pill")).toHaveAttribute("aria-label", "Opus 5.5, Medium effort, change model or effort");
  for (const label of await page.locator(".composer-foot fieldset.segmented label").all()) {
    expect((await label.boundingBox())!.height).toBeLessThanOrEqual(30);
  }
  expect(await page.locator(".composer-foot").evaluate((n) => n.scrollWidth - n.clientWidth)).toBe(0);
});

test("Settings and Back keep focus where the user expects", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeFocused();
  await expect(page.locator("#key-status")).toHaveText("Anthropic key saved in your Keychain.");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Settings" })).toBeFocused();
  await expect(page.locator("#page-actions")).toBeVisible();
});

test("only the selected mode is highlighted", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const chatLabel = page.locator("fieldset.segmented label", { hasText: "Chat" }).first();
  const controlLabel = page.locator("fieldset.segmented label", { hasText: "Scout" });
  await expect(chatLabel).toHaveClass(/\bon\b/);
  await expect(controlLabel).not.toHaveClass(/\bon\b/);
  await page.getByRole("radio", { name: "Scout" }).check();
  await expect(controlLabel).toHaveClass(/\bon\b/);
  await expect(chatLabel).not.toHaveClass(/\bon\b/);
});

test("a restored conversation opens scrolled to the newest message", async ({ page }) => {
  const now = Date.now();
  const history = Array.from({ length: 6 }, (_, i) => ({
    at: now - 60000 + i,
    question: "Question number " + i,
    answer: "Answer number " + i + "\n\n- point one\n- point two\n- point three",
    kind: "chat",
  }));
  await openPopup(page, { keys: { anthropic: GOOD_KEY }, data: { history } });
  const last = page.getByRole("log").getByText("Answer number 5");
  await expect(last).toBeInViewport();
});

test("the newest message stays in view when the composer grows", async ({ page }) => {
  const now = Date.now();
  const history = Array.from({ length: 6 }, (_, i) => ({
    at: now - 60000 + i, question: "Question number " + i, answer: "Answer number " + i + "\n\n- a\n- b\n- c", kind: "chat",
  }));
  await openPopup(page, { keys: { anthropic: GOOD_KEY }, data: { history } });
  await page.getByRole("radio", { name: "Scout" }).check();
  await page.getByLabel("Ask about this page").fill("one\ntwo\nthree\nfour");
  await expect(page.getByRole("log").getByText("Answer number 5")).toBeInViewport();
  await expect(page.getByRole("log").locator("li").last()).toBeInViewport();
});

test("scrolling up to read is respected while the composer grows", async ({ page }) => {
  const now = Date.now();
  const history = Array.from({ length: 6 }, (_, i) => ({
    at: now - 60000 + i, question: "Question number " + i, answer: "Answer number " + i + "\n\n- a\n- b\n- c", kind: "chat",
  }));
  await openPopup(page, { keys: { anthropic: GOOD_KEY }, data: { history } });
  await expect(page.getByRole("log").getByText("Answer number 5")).toBeInViewport();
  await page.locator("#thread").evaluate(async (t) => {
    t.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 300));
    t.dispatchEvent(new Event("scroll"));
  });
  await page.getByLabel("Ask about this page").fill("one\ntwo\nthree\nfour");
  await expect(page.getByRole("log").getByText("Question number 0")).toBeInViewport();
});

test("Open in new tab: the header button opens Scout as its own page, which hides page-only actions and reads no page", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const header = page.locator("#chat-view > header");
  const open = header.getByRole("button", { name: "Open Scout in a new tab" });
  await expect(open).toBeVisible();
  await page.evaluate(() => ((globalThis as unknown as { close: () => void }).close = () => undefined));
  await open.click();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __created?: string[] }).__created)).toEqual([new URL("/popup.html?view=page", page.url()).href]);

  await openPopup(page, { keys: { anthropic: GOOD_KEY }, path: "/popup.html?view=page" });
  await expect(page.getByRole("heading", { name: "Scout AI Assistant" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Scout in a new tab" })).toBeHidden();
  await expect(page.getByRole("button", { name: "New chat" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Summarize this page" })).toBeHidden();
  await expect(page.getByRole("button", { name: "More actions" })).toBeHidden();
  await expect(page.getByRole("radio", { name: "Scout" })).toBeHidden();

  // A plain chat (owner 2026-11-02): no page or tab wording, and @ attaches no tab.
  const box = page.getByRole("textbox", { name: "Ask anything" });
  await expect(box).toBeVisible();
  await expect(page.locator("#composer-help")).not.toContainText("tab");
  await box.fill("@");
  await expect(page.locator("#mention-list")).toBeHidden();
  await box.fill("What is 2 + 2?");
  await page.keyboard.press("Enter");
  await expect(page.getByText("The widget costs")).toBeVisible();
  await expect(page.getByText("Could not read this page")).toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as { __reads?: number }).__reads ?? 0)).toBe(0);
});

test.describe("touch device", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 760 } });
  test("a long draft keeps Send above a short keyboard and page actions return on blur", async ({ page }) => {
    await openPopup(page, { keys: { anthropic: GOOD_KEY }, pageData: { ...PAGE, url: "https://www.youtube.com/watch?v=aaaaaaaaaaa" } });
    const field = page.locator("#question");
    await field.fill("A longer draft with several lines. ".repeat(18));
    for (const height of [375, 340, 265, 375]) {
      await page.setViewportSize({ width: 393, height });
      await expect(page.locator("#send")).toBeInViewport({ ratio: 1 });
      await expect(field).toBeInViewport({ ratio: 1 });
    }
    await field.blur();
    await expect(page.locator("#page-actions button:visible")).toHaveCount(4);
    await expect(field).toHaveValue("A longer draft with several lines. ".repeat(18));
  });

  test("Open in new tab is Mac only: no button on iPhone", async ({ page }) => {
    await openPopup(page, { keys: { anthropic: GOOD_KEY } });
    await expect(page.getByRole("button", { name: "New chat" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open Scout in a new tab" })).toBeHidden();
  });

  test("Summarize, Explain and the question box stay pinned to the bottom as the sheet changes height (owner 2026-10-18)", async ({ page }) => {
    await openPopup(page, { keys: { anthropic: GOOD_KEY } });
    const starters = page.locator("#composer > #page-tools");
    await expect(starters).toBeVisible();
    await expect(page.locator("#composer")).toHaveCSS("position", "fixed");
    const fromBottom = async (): Promise<number> =>
      page.evaluate(() => innerHeight - document.querySelector("#page-tools")!.getBoundingClientRect().bottom);
    const before = await fromBottom();
    for (const height of [420, 700, 520]) {
      await page.setViewportSize({ width: 393, height });
      // WebKit can report the new innerHeight before it has composited the
      // fixed layer. Check the first painted layout, including the exact inset.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await page.evaluate(() => innerHeight)).toBe(height);
      expect(await fromBottom()).toBe(before);
    }
    // Typing: back in the page flow, where the keyboard fit sizes the panel.
    await page.getByRole("textbox", { name: /Ask about this page/ }).focus();
    await expect(page.locator("#composer")).toHaveCSS("position", "relative");
    await page.getByRole("textbox", { name: /Ask about this page/ }).fill("What does it cost?");
    await page.keyboard.press("Enter");
    await expect(page.getByText("The widget costs")).toBeVisible();
    await expect(starters).toBeHidden();
  });
  test("Find coupons opens right above the + button, not above Summarize / Explain (owner 2026-10-18)", async ({ page }) => {
    await openPopup(page, { keys: { anthropic: GOOD_KEY } });
    await expect(page.locator("#composer > #page-tools")).toBeVisible();
    await page.getByRole("button", { name: "More actions" }).tap();
    const menu = page.locator("#plus-menu");
    await expect(menu).toBeVisible();
    const [m, box, plus, starters] = await Promise.all(
      ["#plus-menu", ".composer-box", "#plus", "#page-tools"].map((s) => page.locator(s).boundingBox()),
    );
    // Just above the question box, starting at its left edge by the + button.
    expect(box!.y - (m!.y + m!.height)).toBeGreaterThanOrEqual(0);
    expect(box!.y - (m!.y + m!.height)).toBeLessThanOrEqual(10);
    expect(Math.abs(m!.x - box!.x)).toBeLessThanOrEqual(2);
    expect(m!.x).toBeLessThanOrEqual(plus!.x);
    // It covers the starters rather than floating over the empty-chat logo above them.
    expect(m!.y + m!.height).toBeGreaterThan(starters!.y);
    await page.getByRole("button", { name: "Find coupons" }).tap();
    await expect(menu).toBeHidden();
    // Tapping it starts the coupon search (the run itself is covered in coupons.spec.ts).
    await expect(page.getByRole("log").getByText("Find the best coupon for this cart.")).toBeVisible();
  });
});

test("RunPod deployment offers coupons directly without video actions", async ({ page }) => {
  await openPopup(page, { keys: { anthropic: GOOD_KEY }, pageData: { ...PAGE, url: "https://console.runpod.io/deploy" } });
  await expect(page.locator("#page-domain")).toHaveText("console.runpod.io");
  await expect(page.locator("#page-coupon")).toBeVisible();
  await expect(page.locator("#page-actions button:visible")).toHaveText(["Find coupons", "Summarize", "Key points"]);
  await page.locator("#question").fill("A pending question");
  await expect(page.locator("#page-coupon")).toBeVisible();
});
