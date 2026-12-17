import { expect, test, type Page } from "@playwright/test";
import { join, resolve } from "node:path";
import { withWorker } from "../../tests/e2e/worker";

// Exercise the release popup and background worker, with local fixture pages,
// example conversations and a mock native bridge. Never send a real request,
// change an account, or modify Scout's markup, stylesheet or typography.
const root = resolve(new URL(".", import.meta.url).pathname, "../..");
const out = resolve(process.env.OUT ?? join(root, "build/appstore-panels"));
const devices = {
  iphone: {
    viewport: { width: 393, height: 664 },
    screen: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
  },
  ipad: { viewport: { width: 400, height: 650 }, screen: { width: 1032, height: 1376 }, hasTouch: true },
  mac: { viewport: { width: 400, height: 600 }, screen: { width: 1440, height: 900 } },
};
const model = "claude-sonnet-5-5";
const scenes = {
  find: {
    url: "https://pine.example/account",
    title: "My account",
    text: "Account settings. Billing. Invoices. November 1. Paid.",
  },
  ask: {
    url: "https://pine.example/ridge",
    title: "Ridge rain shell",
    text: "Unworn items with tags can be returned or exchanged within 30 days of delivery. Final sale excluded. Free exchanges. Returns by mail incur a $6 fee. In-store returns are free.",
  },
  summary: {
    url: "https://trail.example/lake",
    title: "Juniper Lake hiking guide",
    text: "Juniper Lake is a 4-mile loop with 650 feet of climbing. Allow two hours. The trailhead lot fills up by 8 a.m. Take the east fork for views of the lake. The best picnic spot is on the north shore.",
  },
  coupons: { url: "https://pine.example/cart", title: "Your cart", text: "Cart. Ridge shell. Total $100." },
  workflow: { url: "https://pine.example/store", title: "Pine", text: "Store. Jackets. Gear." },
  tabs: {
    url: "https://trail.example/juniper",
    title: "Juniper Lake",
    text: "A 4-mile loop. 650 ft of climbing. Two hours. Lake views.",
  },
  approve: {
    url: "https://pine.example/tours",
    title: "Guided walks",
    text: "Sunrise hike. Saturday 8 am. 2 hikers. Send request.",
  },
};
type Scene = keyof typeof scenes;
const overview = [
  "**Juniper Lake** is a two-hour loop with lake views and a gentle climb.",
  "",
  "| Distance | Climb | Time |",
  "|---|---|---|",
  "| 4 miles | 650 ft | 2 hours |",
  "",
  "- **Arrive before 8 a.m.** to get a parking spot.",
  "- Follow the **east fork** for views across the lake.",
  "- Take a **picnic break** on the north shore before heading back.",
].join("\n");
const answers = [
  "Yes. You have **30 days from delivery** to return it. Keep the tags on and try it on indoors. Final sale items are excluded.",
  "Exchanges are **free**. Here’s how the options compare.\n\n| Option | Cost |\n|---|---|\n| Exchange for another size | Free |\n| Return in store | Free |\n| Return by mail | $6 |",
];

function eventStream(blocks: Record<string, unknown>[], tool = false) {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 1650, output_tokens: 1 } } },
    ...blocks.flatMap((b, index) => {
      const { delta, ...content_block } = b;
      return [
        { type: "content_block_start", index, content_block },
        ...(delta ? [{ type: "content_block_delta", index, delta }] : []),
        { type: "content_block_stop", index },
      ];
    }),
    {
      type: "message_delta",
      delta: { stop_reason: tool ? "tool_use" : "end_turn" },
      usage: { output_tokens: 82 },
    },
    { type: "message_stop" },
  ];
  return events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}
const message = (text: string) => ({ type: "text", text: "", delta: { type: "text_delta", text } });
const tool = (name: string, args: object, narration?: string) =>
  eventStream(
    [
      ...(narration ? [message(narration)] : []),
      {
        type: "tool_use",
        id: "t" + name,
        name,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(args) },
      },
    ],
    true,
  );
const clicks = (refs: string[], note: string) =>
  tool("act", { actions: refs.map((ref) => ({ type: "click", target: { ref } })) }, note);
const find = [
  clicks(["e1", "e2"], "I’ll check your account settings for billing."),
  clicks(["e3", "e4"], "I found your invoices. I’ll open the latest one."),
  tool("finish", {
    completed: true,
    summary:
      "Your **November invoice** is open and marked **Paid**. Select Download PDF to save it.\n\nTo get back here, go to **Account settings → Billing → Invoices**.",
  }),
];
const codeSource = "https://pine.example/offers";
const codes = ["HIKE10", "TRAIL20", "SPRING", "PACK15"];
const codesReply = eventStream([
  {
    type: "web_search_tool_result",
    content: [{ type: "web_search_result", url: codeSource, title: "Pine offers" }],
  },
  {
    type: "web_fetch_tool_result",
    content: {
      type: "web_fetch_result",
      url: codeSource,
      content: {
        type: "document",
        source: {
          type: "text",
          media_type: "text/plain",
          data: codes.map((c) => "Use code " + c + " at checkout").join("\n"),
        },
        title: "Pine offers",
      },
    },
  },
  message(codes.map((c) => c + " | " + codeSource + ' | "Use code ' + c + ' at checkout" | -').join("\n")),
]);

async function open(page: Page, scene: Scene, mac: boolean) {
  const resources = resolve(
    process.env[mac ? "SCOUT_MAC_RES" : "SCOUT_IOS_RES"] || join(root, "apple/Extension/Resources"),
  );
  await page.addInitScript(
    ({ site, scene, mac, overview, model }) => {
      const tab = { id: 1, windowId: 1, active: true, ...site };
      const second = {
        id: 2,
        windowId: 1,
        active: false,
        url: "https://trail.example/cedar",
        title: "Cedar Ridge",
        text: "A 6-mile loop. 1200 ft of climbing. Three hours. Valley views.",
      };
      const apple = scene === "summary";
      const data: Record<string, unknown> = {
        settings: { provider: "anthropic", model, effort: "high", retention: "30" },
        aiConsent: { anthropic: { at: Date.now(), version: 3 } },
        modelMigration: "haiku-5-5-high",
        look: "glasshouse",
      };
      const g = globalThis as unknown as Record<string, unknown>;
      const names =
        scene === "coupons"
          ? ["Coupon code", "Apply", "Place order"]
          : scene === "approve"
            ? ["Sunrise hike", "Saturday", "2 hikers", "Send request"]
            : ["Account settings", "Billing", "Invoices", "November invoice"];
      const elements = names.map((name, i) => ({
        ref: "e" + (i + 1),
        name,
        x: 50,
        y: 40 + i * 40,
        ...(scene === "coupons" && !i
          ? { role: "textbox", tag: "input", type: "text" }
          : { role: "button", tag: "button" }),
      }));
      let total = 100,
        code = "",
        error = "";
      const handler = (req: {
        type: string;
        target?: { ref?: string };
        action?: { type: string; ref?: string; text?: string };
      }) => {
        if (req.type === "scout:snapshot")
          return {
            url: tab.url,
            title: tab.title,
            elements,
            truncated: false,
            viewport: { width: 400, height: 600 },
            text: scene === "coupons" ? "Subtotal: $100.00\n" + error + "Total: $" + total.toFixed(2) : site.text,
          };
        if (req.type === "scout:task-probe") return elements.find((e) => e.ref === req.target?.ref);
        const a = req.action;
        if (a?.type === "type") {
          code = a.text ?? "";
          error = "";
        }
        if (a?.type === "click" && a.ref === "e2" && scene === "coupons") {
          total = code === "TRAIL20" ? 80 : 100;
          error = total === 100 ? "Invalid coupon code.\n" : "";
        }
        return { ok: true, action: a?.type, message: "ok" };
      };
      g.__safariScoutHandle = handler;
      g.__safariScoutOverlay = () => true;
      g.browser = {
        runtime: {
          getPlatformInfo: async () => ({ os: mac ? "mac" : "ios" }),
          sendNativeMessage: async (_app: string, m: { type: string; account: string }) => {
            if (m.type === "policy.get") return { ok: true, blocked: [] };
            if (m.type === "ai.apple.status") return { ok: true, available: apple };
            if (m.type === "ai.apple.generate" && apple) return { ok: true, text: overview };
            if (m.type === "keychain.get" && !apple && m.account === "anthropic")
              return { ok: true, value: "sk-ant-synthetic-scout-capture" };
            return { ok: true };
          },
        },
        alarms: {
          get: async () => undefined,
          create: async () => {},
          clear: async () => true,
          onAlarm: { addListener() {} },
        },
        storage: {
          onChanged: { addListener() {} },
          local: {
            get: async (k: string | string[] | null) =>
              JSON.parse(
                JSON.stringify(
                  Object.fromEntries(
                    (k === null ? Object.keys(data) : [k].flat())
                      .filter((key) => key in data)
                      .map((key) => [key, data[key]]),
                  ),
                ),
              ),
            set: async (items: Record<string, unknown>) => {
              Object.assign(data, JSON.parse(JSON.stringify(items)));
            },
            remove: async () => {},
            clear: async () => {},
          },
        },
        tabs: {
          query: async (q: { active?: boolean }) => (scene === "tabs" && !q.active ? [tab, second] : [tab]),
          get: async (id: number) => (id === 2 ? second : tab),
          sendMessage: async (_id: number, m: Parameters<typeof handler>[0]) => handler(m),
        },
        permissions: {
          request: async () => true,
          getAll: async () => ({ origins: [new URL(tab.url).origin + "/*"] }),
          remove: async () => true,
        },
        scripting: {
          executeScript: async (inj: {
            target?: { tabId: number };
            files?: string[];
            func?: (...args: unknown[]) => unknown;
            args?: unknown[];
          }) => {
            if (scene === "tabs") return [{ result: inj.target?.tabId === 2 ? second : tab }];
            if (inj.files) return [];
            if (inj.func && inj.args) return [{ result: await inj.func(...inj.args) }];
            return [{ result: { ...site, meta: {} } }];
          },
        },
      };
    },
    { site: scenes[scene], scene, mac, overview, model },
  );
  let count = 0;
  await page.route("**/*", (r) => r.abort());
  await withWorker(page);
  await page.route("https://scout.example/**", (r) => {
    const path = new URL(r.request().url()).pathname.slice(1);
    if (!/^(popup.html|popup.js|background.js|icons\/[\w-]+\.png)$/.test(path)) return r.abort();
    return r.fulfill({ path: join(resources, path) });
  });
  await page.route("https://api.anthropic.com/v1/models**", (r) =>
    r.fulfill({ json: { data: [{ id: model, display_name: "Claude Sonnet 5.5" }] } }),
  );
  await page.route("https://api.anthropic.com/v1/messages", (r) => {
    const i = count++;
    const body =
      scene === "find"
        ? find[i]
        : scene === "approve"
          ? clicks(["e1", "e2", "e3", "e4"], "I’ll select the sunrise hike for two.")
          : scene === "tabs"
            ? eventStream([
                message(
                  "**Juniper Lake** is the shorter hike, with 550 feet less climbing.\n\n| Trail | Distance | Time |\n|---|---|---|\n| Juniper Lake [1] | 4 miles | 2 hours |\n| Cedar Ridge [2] | 6 miles | 3 hours |\n\nPick **Cedar Ridge** for valley views if you have an extra hour.",
                ),
              ])
            : scene === "coupons"
              ? codesReply
              : eventStream([message(answers[i] ?? "")]);
    return r.fulfill({ contentType: "text/event-stream", body });
  });
  await page.goto("/popup.html");
  await expect(page.locator("#question")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-look", "glasshouse");
}
async function capture(page: Page, scene: Scene) {
  const ask = async (q: string, result: string) => {
    await page.locator("#question").fill(q);
    await page.locator("#send").click();
    await expect(page.locator("#log .msg.assistant").last()).toContainText(result);
    await expect(page.locator("#stop")).toBeHidden();
  };
  if (scene === "find" || scene === "approve") {
    await page
      .locator("#question")
      .fill(scene === "find" ? "Find my latest invoice and open it." : "Ask about two spots for Saturday’s hike.");
    await page.getByRole("radio", { name: "Scout" }).check();
    await page.getByRole("button", { name: "Start task" }).click();
    if (scene === "find") {
      await page.locator("#confirm-once").click();
      await expect(page.locator("#task .trace-head")).toContainText("Finished", { timeout: 18000 });
      await page.locator("#task .trace-head").click();
      await expect(page.locator("#task .say")).toHaveCount(2);
      await expect(page.locator("#log")).toContainText("November invoice");
    } else {
      await expect(page.locator("#confirm-what")).toBeVisible({ timeout: 12000 });
      await page.locator("#task .trace-head").click();
    }
  } else if (scene === "ask") {
    await ask("Can I return this jacket if it doesn’t fit?", "30 days");
    await ask("What does it cost to exchange it?", "Exchanges");
  } else if (scene === "summary") {
    await ask("Summarize this trail guide", "Juniper Lake");
  } else if (scene === "coupons") {
    await page.locator("#page-coupon").click();
    await page.getByRole("button", { name: "Use the best one" }).click({ timeout: 65000 });
    await expect(page.locator("#log .msg.assistant").last()).toContainText("TRAIL20", { timeout: 15000 });
  } else if (scene === "workflow") {
    await page.locator("#plus").click();
    await page.locator("#workflows").click();
    const d = page.locator("#workflow-dialog");
    await d.getByRole("button", { name: "New workflow" }).click();
    await d.getByLabel("Workflow name").fill("Weekend gear check");
    await d
      .getByRole("textbox", { name: /Steps/ })
      .fill(
        "Find waterproof jackets in medium.\nShow in-stock options under $150.\nCompare the three lightest jackets.",
      );
    await d.getByRole("button", { name: "Save workflow" }).click();
    await expect(d.getByRole("heading", { name: "Weekend gear check" })).toBeVisible();
  } else if (scene === "tabs") {
    await page.locator("#plus").click();
    await page.getByRole("button", { name: "Compare tabs" }).click();
    const d = page.getByRole("dialog", { name: "Compare tabs" });
    await d.getByRole("checkbox", { name: /Cedar Ridge/ }).check();
    await d.getByRole("button", { name: "Prepare comparison" }).click();
    const posted = page.waitForRequest("https://api.anthropic.com/v1/messages");
    await page.locator("#send").click();
    const content = (await posted).postData();
    expect(content).toContain("4-mile loop");
    expect(content).toContain("6-mile loop");
    await expect(page.locator("#log .msg.assistant").last()).toContainText("extra hour");
    await expect(page.locator("#stop")).toBeHidden();
  }
  if (scene === "workflow") await page.locator("#workflow-dialog h3").click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(850);
  await page.locator("#thread").evaluate((e) => (e.scrollTop = 0));
  await page.waitForTimeout(200);
}
for (const [device, options] of Object.entries(devices)) {
  test.describe(device, () => {
    test.use({ ...options, deviceScaleFactor: 3 });
    for (const scene of Object.keys(scenes) as Scene[]) {
      if (scene === "tabs" && device !== "mac") continue;
      test(scene, async ({ page }) => {
        await open(page, scene, device === "mac");
        await capture(page, scene);
        await page.screenshot({ path: join(out, device + "-" + scene + ".png"), animations: "disabled" });
      });
    }
  });
}
