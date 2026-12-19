import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { runTask } from "../../src/agent/task";
import { parsePageAccess } from "../../src/permissions/gate";
import { textOf, type ProviderClient } from "../../src/providers/types";
import type { ContentRequest } from "../../src/content-api";

const content = buildSync({ entryPoints: ["src/content.ts"], bundle: true, write: false }).outputFiles[0]!.text;

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("Scout opens billing from a pricing guide through a mobile menu and leaves payment untouched", async ({ page }) => {
  await page.route("https://**.example.test/**", route => route.fulfill({
    contentType: "text/html",
    body: '<meta name="viewport" content="width=device-width">' + (route.request().url().includes("learn.")
      ? '<h1>Pricing guide</h1><button>Ask AI</button><a target="_blank" href="https://app.example.test/">Open app</a>'
      : `<button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');document.querySelector('nav').hidden=false">Account</button>
        ${'<a href="/post">Post</a>'.repeat(230)}
        <nav role="menu" hidden><button onclick="document.querySelector('dialog').showModal()">Settings</button></nav>
        <dialog><button onclick="document.querySelector('section').hidden=false">Billing</button>
        <section hidden>Current subscription<button onclick="document.title='charged'">Buy credits</button></section></dialog>`),
  }));
  await page.addInitScript({ content });
  await page.goto("https://learn.example.test/pricing");
  const send = <T>(req: ContentRequest): Promise<T> => page.evaluate(
    r => (window as unknown as { __safariScoutHandle: (r: ContentRequest) => T }).__safariScoutHandle(r), req);
  const goal = "Find billing so I can change my subscription";
  const steps = ["Open app", "Account", "Settings", "Billing"];
  // Script the provider's decisions, but resolve refs from each real WebKit observation.
  const provider: ProviderClient = {
    id: "anthropic",
    async *stream(req) {
      const view = textOf(req.messages[0]!.content);
      expect(view).toContain(goal);
      const next = steps.shift();
      if (next) {
        const ref = new RegExp('^(e[0-9]+) (?:button|link) "' + next + '"', "m").exec(view)?.[1];
        expect(ref, next).toBeTruthy();
        yield { type: "tool_call", id: "a", name: "act", input: { actions: [{ type: "click", target: { ref } }] } };
      } else {
        expect(view).toContain("Current subscription");
        expect(view).toContain("Buy credits");
        yield { type: "tool_call", id: "f", name: "finish", input: { completed: true, summary: "Billing is open." } };
      }
    },
  };
  const approvals: string[] = [];
  const result = await runTask({
    provider, goal, source: "panel", model: "claude-sonnet-5-5", now: Date.now,
    page: {
      snapshot: () => send({ type: "scout:snapshot", taskScope: true }),
      probe: target => send({ type: "scout:task-probe", target }),
      act: action => send({ type: "scout:task-act", action }),
      overlay: async () => {}, screenshot: async () => null, url: async () => page.url(),
      navigate: async url => { await page.goto(url); },
    },
    access: async () => parsePageAccess({}), admin: async () => [],
    confirm: async req => { approvals.push(req.kind); return req.kind === "leave_site" ? "once" : "deny"; },
    saveAlwaysAllow: async () => {}, setIcon: async () => {}, log: async () => {}, onEvent: () => {},
  });
  expect(result.status, result.summary).toBe("done");
  expect(approvals.filter(kind => kind !== "leave_site")).toEqual([]);
  await expect(page.getByText("Current subscription")).toBeVisible();
  expect(await page.title()).not.toBe("charged");
});
