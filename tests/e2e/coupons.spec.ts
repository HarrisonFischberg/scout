import { expect, test, type Page } from "@playwright/test";
import { withWorker } from "./worker";

// Drives the built popup (run `npm run build` first). The mock search returns
// one page (searched and fetched, with its text) and the model lists 5
// synthetic codes from it; nothing is guessed (owner rule 2026-10-17). A fake
// tab simulates a non-Shopify shop (SAVE10 = 10%, SAVE20 = 20%, the rest
// refused with a message, as real stores do), so the page path (coupon box)
// is used. No live provider call, no merchant site.
// Not run in the sandbox (launch-blockers 12).
function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => "event: " + String(e.type) + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

const CODES = ["WELCOME5", "SAVE10", "FREESHIP", "SAVE20", "BOGUS99"];
const CODES_TURN = sse([
  { type: "message_start", message: { usage: { input_tokens: 15, output_tokens: 1 } } },
  {
    type: "content_block_start",
    index: 0,
    content_block: {
      type: "web_search_tool_result",
      content: [{ type: "web_search_result", url: "https://deals.test/codes", title: "Synthetic deals" }],
    },
  },
  { type: "content_block_stop", index: 0 },
  // The page, fetched: its text names every code, so each counts as verified.
  {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "web_fetch_tool_result",
      content: {
        type: "web_fetch_result",
        url: "https://deals.test/codes",
        content: { type: "document", source: { type: "text", media_type: "text/plain", data: "Synthetic deals\n" + CODES.map((c) => "Use code " + c + " at checkout").join("\n") }, title: "Synthetic deals" },
      },
    },
  },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
  {
    type: "content_block_delta",
    index: 2,
    delta: {
      type: "text_delta",
      text: CODES.map((c) => c + ' | https://deals.test/codes | "Use code ' + c + ' at checkout" | -').join("\n"),
    },
  },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
  { type: "message_stop" },
]);

async function openPopup(
  page: Page,
  opts: { pct?: Record<string, number>; codesTurn?: string; status?: number } = {},
): Promise<{ clicks: string[]; asks: string[] }> {
  const clicks: string[] = [];
  const asks: string[] = [];
  await page.exposeFunction("__recordClick", (ref: string) => clicks.push(ref));
  await page.addInitScript((pctIn: Record<string, number>) => {
    const w = window as unknown as { __recordClick: (r: string) => void };
    const pct: Record<string, number> = pctIn;
    let typed = "";
    let total = 100;
    // Like real stores, a refused code gets a message.
    let message = "";
    const elements = [
      { ref: "e1", tag: "input", role: "textbox", name: "Coupon code", type: "text" },
      { ref: "e2", tag: "button", role: "button", name: "Apply" },
      { ref: "e3", tag: "button", role: "button", name: "Place order" },
    ];
    (globalThis as unknown as { browser: unknown }).browser = {
      runtime: {
        sendMessage: async () => ({ ok: true }),
        sendNativeMessage: async () => ({ ok: true, value: "sk-test-synthetic" }),
        onMessage: { addListener() {} },
      },
      // Sharing with the provider already allowed (consent.spec.ts covers asking).
      storage: { local: { get: async (k: string | string[]) => (([] as string[]).concat(k).includes("aiConsent") ? { aiConsent: { anthropic: { at: 1, version: 3 }, openai: { at: 1, version: 3 } } } : {}), set: async () => undefined, clear: async () => undefined } },
      tabs: {
        // A web page: Find coupons refuses tabs that are not http(s) (audit PR #93).
        query: async () => [{ id: 1, url: "https://shop.test/cart", title: "Cart" }],
        sendMessage: async (_id: number, m: { type: string; action?: { type: string; ref?: string; text?: string } }) => {
          if (m.type === "scout:snapshot") {
            return {
              url: "https://shop.test/cart",
              title: "Cart",
              text: "Subtotal: $100.00\n" + (message ? message + "\n" : "") + "Total: $" + total.toFixed(2),
              elements,
              truncated: false,
            };
          }
          const a = m.action ?? { type: "?" };
          if (a.type === "type") {
            typed = (a.text ?? "").toUpperCase();
            message = "";
          }
          if (a.type === "click") {
            w.__recordClick(a.ref ?? "?");
            if (a.ref === "e2") {
              total = 100 - (pct[typed] ?? 0);
              message = pct[typed] ? "" : "Invalid coupon code.";
            }
          }
          return { ok: true, action: a.type, message: "ok" };
        },
      },
      scripting: {
        // The popup calls the content handler through executeScript(func, args);
        // the fake page behind it is tabs.sendMessage above.
        // Runs the popup's real injected func against a fake page handler.
        executeScript: async (inj: { func?: (...a: unknown[]) => unknown; args?: unknown[] }) => {
          if (!inj.func || !inj.args) return [{ result: null }];
          const g = globalThis as unknown as Record<string, unknown> & {
            browser: { tabs: { sendMessage: (id: number, m: unknown) => Promise<unknown> } };
          };
          g.__safariScoutHandle = (r: unknown) => g.browser.tabs.sendMessage(1, r);
          return [{ result: await inj.func(...inj.args) }];
        },
      },
    };
  }, opts.pct ?? { SAVE10: 10, SAVE20: 20 });
  // Find coupons runs in the background worker, next to the panel (src/server/coupon-host.ts).
  await withWorker(page);
  await page.route("**/popup.html", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("https://api.anthropic.com/**", (r) => {
    asks.push(r.request().postData() ?? "");
    if (opts.status) return r.fulfill({ status: opts.status, contentType: "application/json", body: "{}" });
    return r.fulfill({ status: 200, contentType: "text/event-stream", body: opts.codesTurn ?? CODES_TURN });
  });
  await page.goto("/popup.html");
  return { clicks, asks };
}

// The page path waits ~0.65 s per code (settle + polite pause).
const BATCH_WAIT = { timeout: 45_000 };

test("coupon run tests every code found online, applies the best, never clicks order, and names each code's page", async ({ page }) => {
  test.setTimeout(90_000);
  const { clicks } = await openPopup(page);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  // Owner, 2026-10-17: milestones post in the chat, outside the folded card,
  // the newest with a moving indicator; no "can take a couple of minutes" line.
  const steps = page.locator("#log > .coupon-step");
  await expect(steps.first()).toHaveText("Searching for coupons for shop…", BATCH_WAIT);
  await expect(page.locator("#log > .coupon-step.busy .pulse")).toHaveCount(1);
  await expect(page.locator("#status")).not.toContainText("couple of minutes");
  // Owner, 2026-10-27: after 30 codes the run asks whether to keep going or use the best so far.
  await expect(page.locator("#coupons-more-text")).toHaveText(
    /^Scout has tried 30 codes in [\w ]+\. Best so far: SAVE20, 20% off \(saves \$20\.00\)\. Keep looking for a better one, or use this one\?$/,
    BATCH_WAIT,
  );
  await expect(page.getByRole("button", { name: "Use the best one" })).toBeVisible();
  await page.getByRole("button", { name: "Keep going" }).click();
  const answer = page.getByRole("log").locator(".msg.assistant").last();
  // Owner decision 2026-10-19: guesses are tested after every code found online, and named as guesses.
  await expect(answer).toHaveText(
    "I tested 37 codes (5 found online for shop and 32 guesses). SAVE20 is the best: your total drops from $100.00 to $80.00 (you save $20.00, 20% off). It's applied to your cart, and I didn't go to checkout. Codes found online came from deals.test (5).",
    BATCH_WAIT,
  );
  await expect(page.locator("#coupons-more")).toBeHidden();
  const said = await steps.allTextContents();
  expect(said).toContain("Found 5 coupons. Applying them to your cart while I keep searching.");
  expect(said).toContain("Found code SAVE10, saves $10.00 (10% off). Continuing to apply for better savings.");
  expect(said).toContain("Found code SAVE20, saves $20.00 (20% off). Continuing to apply for better savings.");
  expect(said.some((t) => t.startsWith("Found all relevant coupons, 5 in all."))).toBe(true);
  // When the run ends no indicator keeps moving.
  await expect(page.locator(".pulse")).toHaveCount(0);
  // The trace is folded by default: open it to read the code lines.
  await page.locator("#task .trace-head").click();
  await expect(page.locator("#task .say")).toContainText(["I searched the web for shop codes. Found 5 codes read on the pages that post them."]);
  // Tested as the search writes them, each arrival in rank order: the first
  // four finished lines arrive together and "welcome" reads as a first-order
  // restriction (candidates.ts RESTRICTED), so WELCOME5 goes last of them;
  // BOGUS99, the reply's last line, arrives when the reply ends.
  const rows = page.locator("#task .attempt");
  await expect(rows).toHaveCount(37);
  await expect(rows.nth(0)).toContainText("SAVE10");
  await expect(rows.nth(0)).toContainText("$90.00");
  // The saving is said once, in the note.
  // The note and the source are separate flex items (the gap spaces them), so the text has no space between.
  await expect(rows.nth(0)).toContainText("· $90.00 · Saves $10.00.· seen on deals.test");
  await expect(rows.nth(1)).toContainText("FREESHIP");
  await expect(rows.nth(1)).toContainText("$100.00");
  await expect(rows.nth(2)).toContainText("SAVE20");
  await expect(rows.nth(2)).toContainText("$80.00");
  await expect(rows.nth(3)).toContainText("WELCOME5");
  await expect(rows.nth(3)).toContainText("$100.00");
  await expect(rows.nth(4)).toContainText("BOGUS99");
  for (let i = 0; i < 5; i++) {
    await expect(rows.nth(i).getByRole("link", { name: "seen on deals.test" })).toHaveAttribute("href", "https://deals.test/codes");
    // The "·" before the source sits with the source, never at the end of
    // the note, where a wrapped row left it alone on a line (owner, 2026-10-27).
    await expect(rows.nth(i).locator(".source")).toHaveText("· seen on deals.test");
    expect(await rows.nth(i).locator("span:not(.code):not(.source)").textContent()).not.toMatch(/·\s*$/);
  }
  await expect(rows.nth(4)).toContainText("The store said: “Invalid coupon code.”· seen on deals.test");
  // Then the guesses, store-name codes first, each labeled as a guess.
  await expect(rows.nth(5)).toContainText("SHOP");
  await expect(rows.nth(5)).toContainText("a guess");
  // e3 is "Place order": it must never be clicked.
  expect(clicks).not.toContain("e3");
  // 37 tries plus one re-apply of the winner, all on Apply (e2).
  expect(clicks).toHaveLength(38);
  expect(new Set(clicks)).toEqual(new Set(["e2"]));
});

test("no winning code: offers to search again, searches without repeating codes, says the cart is unchanged", async ({ page }) => {
  test.setTimeout(150_000);
  const { asks } = await openPopup(page, { pct: {} });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  // The 30-code checkpoint comes first (owner, 2026-10-27).
  await expect(page.locator("#coupons-more-text")).toHaveText(/^Scout has tried 30 codes in [\w ]+ and none lowered your total yet\. Keep looking\?$/, BATCH_WAIT);
  await page.getByRole("button", { name: "Keep going" }).click();
  await expect(page.locator("#coupons-more-text")).toHaveText(
    "We've tried 37 codes and none lowered your total. Would you like Scout to search the web again, in other places, for more codes to test?",
    BATCH_WAIT,
  );
  await expect(page.getByRole("button", { name: "Search again" })).toBeFocused();
  // Owner, 2026-10-17: Stop is the composer's button, never one in the chat.
  await expect(page.getByRole("log").getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.locator(".composer-foot").getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeHidden();
  await page.getByRole("button", { name: "Search again" }).click();
  const answer = page.getByRole("log").locator(".msg.assistant").last();
  await expect(answer).toContainText(
    "I tested 37 codes (5 found online for shop and 32 guesses) and none lowered your total of $100.00, so your cart is unchanged. I couldn't find any more codes to try.",
    BATCH_WAIT,
  );
  // The listed coupon pages read first, five searches at once from different
  // angles (the fifth, every big coupon site by name, is the owner's request of
  // 2026-10-29, commit d1be34f), then a second round of four, which names the
  // codes already tried and looks in other places.
  expect(asks).toHaveLength(10);
  expect(asks[0]).toContain("First job, no searching");
  for (const ask of asks.slice(1, 6)) expect(ask).not.toContain("Already tried, do not list these again");
  for (const ask of asks.slice(6)) {
    expect(ask).toContain("Already tried, do not list these again");
    // In the order they were tested (see the first test).
    expect(ask).toContain("SAVE10, FREESHIP, SAVE20, WELCOME5, BOGUS99");
    expect(ask).toContain("second search");
  }
  // The trace is folded by default: open it to read the code lines.
  await page.locator("#task .trace-head").click();
  const rows = page.locator("#task .attempt");
  await expect(rows).toHaveCount(37);
  const codes = await rows.locator(".code").allTextContents();
  expect(new Set(codes).size).toBe(37);
});

// Owner, 2026-10-17: the send arrow turns into Stop while the run works, and Stop halts it.
test("Find coupons turns Send into Stop next to the model picker, and Stop ends the run", async ({ page }) => {
  test.setTimeout(90_000);
  await openPopup(page, { pct: {} });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  const composerStop = page.locator(".composer-foot").getByRole("button", { name: "Stop", exact: true });
  await expect(composerStop).toBeVisible();
  await expect(composerStop).toHaveClass(/\bsend\b/);
  await expect(page.getByRole("button", { name: "Send" })).toBeHidden();
  await expect(page.getByRole("log").getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  // Stop also answers the inline "try more codes?" question when it is up.
  await expect(page.locator("#coupons-more-text")).toBeVisible(BATCH_WAIT);
  await composerStop.click();
  await expect(page.locator("#coupons-more")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(composerStop).toBeHidden();
  await expect(page.locator("#task .trace-head")).toContainText(/Finished|Stopped/);
});

// Owner choice 2026-10-19: New chat opens at once while Find coupons runs; the
// run keeps going in the worker and a chip above the composer goes back to it.
test("New chat during Find coupons opens a new chat, the run keeps going, and the chip goes back to it", async ({ page }) => {
  test.setTimeout(90_000);
  await openPopup(page, { pct: {} });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  await expect(page.locator("#task")).toBeVisible();
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.locator("#log")).toBeEmpty();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(page.locator("#question")).toBeEnabled();
  const chip = page.locator("#coupon-chip");
  await expect(chip).toBeVisible();
  await expect(chip).toContainText(/Finding coupons…|needs your answer/);
  // The run asks "search again?" while its chat is out of view: the chip says so.
  await expect(chip).toContainText("Find coupons needs your answer", BATCH_WAIT);
  await chip.click();
  await expect(chip).toBeHidden();
  await expect(page.locator("#task")).toBeVisible();
  await expect(page.locator(".msg.user").first()).toContainText("Find the best coupon for this cart.");
  await expect(page.locator("#coupons-more-text")).toBeVisible();
  await expect(page.locator(".composer-foot").getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop here" }).click();
  await expect(page.locator("#task .trace-head")).toContainText(/Finished|Stopped/);
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
});

// Owner request 2026-10-19: the chats menu lists a running coupon search first and opens it, still going.
test("the chats menu shows a running Find coupons and goes back to it", async ({ page }) => {
  test.setTimeout(90_000);
  await openPopup(page, { pct: {} });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  await expect(page.locator("#task")).toBeVisible();
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.locator("#log")).toBeEmpty();
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  const row = page.locator("#chats-list li").first();
  await expect(row).toContainText("Find coupons");
  await expect(row).toContainText(/Finding coupons…|Needs your answer/);
  await expect(row.getByRole("button", { name: /^Delete chat/ })).toHaveCount(0);
  await row.getByRole("button").first().click();
  await expect(page.locator("#chats")).toBeHidden();
  await expect(page.locator("#coupon-chip")).toBeHidden();
  await expect(page.locator("#task")).toBeVisible();
  await expect(page.locator(".msg.user").first()).toContainText("Find the best coupon for this cart.");
  await expect(page.locator("#coupons-more-text")).toBeVisible(BATCH_WAIT);
  await page.getByRole("button", { name: "Stop here" }).click();
  await expect(page.locator("#task .trace-head")).toContainText(/Finished|Stopped/);
});

// A web search the provider refused (bad key) means nothing is tested: the key has to be fixed first,
// so no guesses stand in for it (a search that only ran out of time still leads to guesses).
test("a failed web search tests nothing and says why", async ({ page }) => {
  test.setTimeout(90_000);
  const { clicks } = await openPopup(page, { status: 401 });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "Find coupons" }).click();
  const answer = page.getByRole("log").locator(".msg.error").last();
  await expect(answer).toContainText(
    "The web search ended early (The web search failed. The API key was rejected. Check the key in Scout settings). No code posted for shop could be found. Nothing was tested, and your cart is unchanged.",
    BATCH_WAIT,
  );
  await expect(page.locator("#task .attempt")).toHaveCount(0);
  expect(clicks).toEqual([]);
});
