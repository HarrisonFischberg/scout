import { expect, test, type Page } from "@playwright/test";

// The Scout app's own chat (src/app/chat.ts, owner request 2026-11-01), loaded
// from a file URL as the iOS app loads it (run `npm run build` first). The
// native bridge is stubbed as window.webkit.messageHandlers.scout; Anthropic
// is mocked at the network layer: no live API call.
const PAGE = new URL("../../apple/App/Chat/chat.html", import.meta.url).href;
const KEY = "sk-ant-test-synthetic-key-0000000000";

function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => "event: " + String(e.type) + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

const ANSWER = sse([
  { type: "message_start", message: { usage: { input_tokens: 40, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} } },
  { type: "content_block_stop", index: 0 },
  {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "web_search_tool_result",
      tool_use_id: "s1",
      content: [
        { type: "web_search_result", url: "https://www.weather.example/paris", title: "Paris weather" },
        { type: "web_search_result", url: "https://news.example.co.uk/today", title: "Today in Paris" },
      ],
    },
  },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "It's **sunny** in Paris today." } },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "citations_delta", citation: { type: "web_search_result_location", url: "https://www.weather.example/paris", title: "Paris weather", cited_text: "Sunny" } },
  },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 1 } } },
  { type: "message_stop" },
]);

async function openApp(page: Page, opts: { key: string | null; apple?: boolean; look?: string }): Promise<{ bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  await page.addInitScript(
    ({ key, apple, look }) => {
      // The shared Keychain: the API key and the look id the Safari extension also reads.
      const saved: Record<string, string> = {};
      if (key) saved.anthropic = key;
      if (look) saved.look = look;
      const w = window as unknown as { webkit: unknown; __setupOpened?: boolean; __keychain?: Record<string, string> };
      w.__keychain = saved;
      w.webkit = {
        messageHandlers: {
          scout: {
            postMessage: async (m: { type?: string; account?: string; value?: string }) => {
              const account = m.account ?? "";
              if (m.type === "keychain.get") return saved[account] ? { ok: true, value: saved[account] } : { ok: true };
              if (m.type === "keychain.set") return (saved[account] = m.value ?? ""), { ok: true };
              if (m.type === "keychain.delete") return delete saved[account], { ok: true };
              if (m.type === "ai.apple.status") return apple ? { ok: true, available: true } : { ok: true, available: false, reason: "device_not_eligible" };
              if (m.type === "ai.apple.generate") return { ok: true, text: "Apple says hi." };
              if (m.type === "app.setup") return (w.__setupOpened = true), { ok: true };
              return { ok: false, error: "unsupported" };
            },
          },
        },
      };
    },
    { key: opts.key, apple: !!opts.apple, look: opts.look ?? null },
  );
  await page.route("https://api.anthropic.com/**", async (route) => {
    const req = route.request();
    if (req.url().includes("/v1/models")) {
      const ok = req.headers()["x-api-key"] === KEY;
      return route.fulfill({ status: ok ? 200 : 401, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: ok ? '{"data":[]}' : '{"error":{"message":"invalid x-api-key"}}' });
    }
    bodies.push(JSON.parse(req.postData() ?? "{}") as Record<string, unknown>);
    return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "text/event-stream", body: ANSWER });
  });
  await page.goto(PAGE);
  return { bodies };
}

test.describe("Scout app chat", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false });

  test("asks Claude after consent, shows the answer with a source chip and sources list, and saves the chat", async ({ page }) => {
    const { bodies } = await openApp(page, { key: KEY });
    await expect(page.getByRole("heading", { name: "Ask Scout anything" })).toBeVisible();
    await page.getByLabel("Message").fill("What's the weather in Paris?");
    await page.getByRole("button", { name: "Send" }).click();

    // Nothing is sent before consent.
    await expect(page.getByRole("dialog", { name: "Share with Anthropic?" })).toBeVisible();
    expect(bodies).toHaveLength(0);
    await page.getByRole("button", { name: "Agree and send" }).click();

    const answer = page.locator(".msg.assistant").last();
    await expect(answer).toContainText("It's sunny in Paris today.");
    await expect(answer.locator("a.cite")).toHaveText("weather");
    await expect(answer.locator("a.cite")).toHaveAttribute("href", "https://www.weather.example/paris");
    await answer.getByRole("button", { name: /2 sources/ }).click();
    await expect(answer.locator(".source-list a")).toHaveCount(2);
    await expect(answer).toContainText("Claude Haiku 5.5");

    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    expect(body.model).toBe("claude-haiku-5-5");
    expect(JSON.stringify(body.tools)).toContain("web_search");
    // A plain chat (owner 2026-11-02): no page or browser in the prompt.
    // The system prompt goes out as text blocks since prompt caching (2026-12).
    expect(JSON.stringify(body.system)).toContain("not attached to a web page or browser tab");
    expect(JSON.stringify(body.system)).not.toContain("in the user's web browser");
    // Message text goes out as text blocks since prompt caching (2026-12); compare the text.
    const plain = (m: Array<{ role: string; content: unknown }>) => m.map((x) => ({ role: x.role, content: Array.isArray(x.content) ? (x.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("") : x.content }));
    expect(plain(body.messages as never)).toEqual([{ role: "user", content: "What's the weather in Paris?" }]);

    // A follow-up sends the conversation so far, without citation markers.
    await page.getByLabel("Message").fill("And tomorrow?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator(".msg.assistant")).toHaveCount(2);
    expect(plain(bodies[1]!.messages as never)).toEqual([
      { role: "user", content: "What's the weather in Paris?" },
      { role: "assistant", content: "It's **sunny** in Paris today." },
      { role: "user", content: "And tomorrow?" },
    ]);

    // New chat clears the screen; the old one is under Chats and opens again.
    await page.getByRole("button", { name: "New chat" }).first().click();
    await expect(page.getByRole("heading", { name: "Ask Scout anything" })).toBeVisible();
    await page.getByRole("button", { name: "Chats" }).click();
    const list = page.getByRole("dialog", { name: "Chats" });
    await expect(list.getByRole("button", { name: /^What.s the weather in Paris\?/ })).toBeVisible();
    await list.getByRole("button", { name: /^What.s the weather in Paris\?/ }).click();
    await expect(page.locator(".msg.user")).toHaveCount(2);

    // The chat is still there after the app restarts, and consent is not asked again.
    await page.reload();
    await page.getByRole("button", { name: "Chats" }).click();
    await expect(page.getByRole("dialog", { name: "Chats" }).locator(".open")).toHaveCount(1);
    await page.getByRole("dialog", { name: "Chats" }).getByRole("button", { name: "Close", exact: true }).click();
    await page.getByLabel("Message").fill("Hi again");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator(".msg.assistant")).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "Share with Anthropic?" })).toBeHidden();
  });

  test("a long buffered reply leaves its opening in view until Jump to latest", async ({ page }) => {
    await openApp(page, { key: KEY });
    const text = Array.from({ length: 60 }, (_, i) => "Paragraph " + (i + 1) + " of this longer answer.").join("\n\n");
    await page.route("https://api.anthropic.com/v1/messages**", (r) => r.fulfill({
      status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "text/event-stream",
      body: sse([
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_stop" },
      ]),
    }));
    await page.getByLabel("Message").fill("Explain this for me.");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "Agree and send" }).click();
    await expect(page.locator(".answer-actions")).toBeAttached();
    const paragraphs = page.locator(".assistant p");
    await expect(paragraphs.first()).toBeInViewport();
    await expect(paragraphs.last()).not.toBeInViewport();
    const latest = page.getByRole("button", { name: "Jump to latest" });
    await latest.tap();
    await expect(latest).toBeHidden();
    await expect(paragraphs.last()).toBeInViewport();
  });

  // Interaction pass 2026-11-11: delete with Undo instead of a confirm, and one send per question.
  test("a deleted chat can be undone, Delete all chats too, and a double tap sends once", async ({ page }) => {
    const { bodies } = await openApp(page, { key: KEY });
    await page.evaluate(() => localStorage.setItem("scout.app.consent", JSON.stringify({ version: 1, at: 1 })));
    await page.reload();
    const starter = page.locator("#starters button").first();
    await starter.dblclick();
    await expect(page.locator(".msg.assistant .answer-actions")).toHaveCount(1);
    expect(bodies).toHaveLength(1);
    await expect(page.locator(".msg.user")).toHaveCount(1);

    await page.getByRole("button", { name: "Chats" }).click();
    const list = page.getByRole("dialog", { name: "Chats" });
    await list.getByRole("button", { name: /^Delete chat/ }).click();
    await expect(list.locator(".open")).toHaveCount(0);
    await list.getByRole("button", { name: "Undo" }).click();
    await expect(list.locator(".open")).toHaveCount(1);
    await list.getByRole("button", { name: "Close", exact: true }).click();

    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Delete all chats" }).click();
    await expect(settings.getByText("1 chat deleted.")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("scout.app.chats"))).toBe("[]");
    await settings.getByRole("button", { name: "Undo" }).click();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("scout.app.chats") ?? "[]").length)).toBe(1);
  });

  test("without a key, asks for one, checks it, and saves it to the Keychain", async ({ page }) => {
    await openApp(page, { key: null });
    await expect(page.getByRole("heading", { name: "Add your Anthropic API key" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    await page.getByLabel("API key").first().fill("sk-ant-wrong-key-but-long-enough-xx");
    await page.getByRole("button", { name: "Save key" }).first().click();
    await expect(page.locator("#key-note")).toHaveText(/rejected/);
    await page.getByLabel("API key").first().fill(KEY);
    await page.getByRole("button", { name: "Save key" }).first().click();
    await expect(page.locator("#key-note")).toHaveText("Key saved in your Keychain.");
    await expect(page.getByRole("heading", { name: "Add your Anthropic API key" })).toBeHidden();
    await page.getByLabel("Message").fill("hello");
    await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  test("without a key but with Apple's model, Apple answers and nothing goes to Anthropic", async ({ page }) => {
    const { bodies } = await openApp(page, { key: null, apple: true });
    await expect(page.getByRole("heading", { name: "Add your Anthropic API key" })).toBeHidden();
    await page.getByLabel("Message").fill("Say hi");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator(".msg.assistant")).toContainText("Apple says hi.");
    await expect(page.locator(".msg.assistant")).toContainText("Apple · on device");
    expect(bodies).toHaveLength(0);
  });

  test("Settings: model choice is used, and Safari setup opens natively", async ({ page }) => {
    const { bodies } = await openApp(page, { key: KEY });
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toContainText("Your key is saved in your Keychain");
    await settings.getByLabel("Model", { exact: true }).selectOption("claude-sonnet-5-5");
    await settings.getByRole("button", { name: "Safari setup" }).click();
    expect(await page.evaluate(() => (window as unknown as { __setupOpened?: boolean }).__setupOpened)).toBe(true);
    await settings.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByLabel("Message").fill("hi");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "Agree and send" }).click();
    await expect(page.locator(".msg.assistant")).toContainText("Claude Sonnet 5.5");
    expect(bodies[0]!.model).toBe("claude-sonnet-5-5");
    expect(bodies[0]!.output_config).toBeUndefined();
  });
  test("Settings: the look picker offers the six Safari looks and saves the pick to the shared Keychain", async ({ page }) => {
    await openApp(page, { key: KEY });
    await expect(page.locator("html")).toHaveAttribute("data-look", "glasshouse");
    await page.getByRole("button", { name: "Settings" }).click();
    const looks = page.getByRole("dialog", { name: "Settings" }).getByRole("radio");
    await expect(looks).toHaveCount(6);
    await expect(page.getByRole("radio", { name: /Glasshouse/ })).toBeChecked();
    await page.getByRole("radio", { name: /Night Ops/ }).check();
    await expect(page.locator("html")).toHaveAttribute("data-look", "nightops");
    await expect.poll(() => page.evaluate(() => (window as unknown as { __keychain: Record<string, string> }).__keychain.look)).toBe("nightops");
    // The API key is untouched by the look.
    expect(await page.evaluate(() => (window as unknown as { __keychain: Record<string, string> }).__keychain.anthropic)).toBe("sk-ant-test-synthetic-key-0000000000");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("heading", { name: "What should Scout do?" })).toBeVisible();
  });

  test("opens in the look picked in Scout in Safari", async ({ page }) => {
    await openApp(page, { key: KEY, look: "cinema" });
    await expect(page.locator("html")).toHaveAttribute("data-look", "cinema");
    await expect(page.getByRole("heading", { name: "What's the plan?" })).toBeVisible();
  });

  test("an unknown shared look keeps Glasshouse", async ({ page }) => {
    await openApp(page, { key: KEY, look: "aurora" });
    await expect(page.getByRole("heading", { name: "Ask Scout anything" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-look", "glasshouse");
  });
});

test.describe("Scout app starter questions", () => {
  test("shows four fresh starters on each launch and on New chat", async ({ page }) => {
    await openApp(page, { key: "sk-ant-test-key" });
    const starters = page.getByRole("list", { name: "Try asking" }).getByRole("button");
    await expect(starters).toHaveCount(4);
    const first = await starters.allTextContents();
    await page.reload();
    await expect(starters).toHaveCount(4);
    const second = await starters.allTextContents();
    for (const t of second) expect(first).not.toContain(t);
    await page.getByRole("button", { name: "New chat" }).first().click();
    await expect(starters).toHaveCount(4);
    const third = await starters.allTextContents();
    for (const t of third) expect(second).not.toContain(t);
  });

  // Owner request 2026-11-02: paste or pick images and have Claude read them.
  test("a picked photo shows as a thumbnail, goes to Claude, and the saved chat keeps only a note", async ({ page }) => {
    const { bodies } = await openApp(page, { key: KEY });
    await expect(page.getByRole("button", { name: "Add image" })).toBeVisible();
    await page.locator("#img-pick").setInputFiles("src/icons/toolbar-128.png");
    const tray = page.getByRole("group", { name: "Attached images" });
    await expect(tray.locator("img")).toHaveCount(1);
    // Images alone can be sent.
    await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
    await page.getByLabel("Message").fill("What is this?");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "Agree and send" }).click();
    await expect(page.locator(".msg.assistant").last()).toContainText("It's sunny in Paris today.");
    await expect(page.locator(".msg.user .msg-images img")).toHaveCount(1);
    await expect(tray).toBeHidden();
    const content = bodies[0]!.messages as Array<{ content: Array<Record<string, any>> }>;
    expect(content[0]!.content[0]).toEqual({ type: "text", text: "What is this?" });
    expect(content[0]!.content[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    const saved = await page.evaluate(() => JSON.stringify(localStorage));
    expect(saved).not.toContain(content[0]!.content[1]!.source.data);
    // Reopened from Chats, the question shows "1 image".
    await page.getByRole("button", { name: "New chat" }).first().click();
    await page.getByRole("button", { name: "Chats" }).click();
    await page.getByRole("dialog", { name: "Chats" }).getByRole("button", { name: /^What is this\?/ }).click();
    await expect(page.locator(".msg.user .img-note")).toHaveText("1 image");
  });

  test("without a key, an image question says it needs one", async ({ page }) => {
    const { bodies } = await openApp(page, { key: null, apple: true });
    await page.locator("#img-pick").setInputFiles("src/icons/toolbar-128.png");
    await page.getByLabel("Message").fill("What is this?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Reading images needs an API key.")).toBeVisible();
    expect(bodies).toHaveLength(0);
  });
});
