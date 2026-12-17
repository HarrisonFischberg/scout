import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { runTask } from "../../src/agent/task";
import type { ContentRequest } from "../../src/content-api";
import { parsePageAccess } from "../../src/permissions/gate";
import { textOf, type ProviderClient } from "../../src/providers/types";

const content = buildSync({ entryPoints: ["src/content.ts"], bundle: true, write: false }).outputFiles[0]!.text;

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("mobile Scout completes 220 changing steps on the same URL within the default spending limit", async ({ page }) => {
  test.setTimeout(60_000);
  const count = 220;
  const goal = "Open every entry in sequence until the catalog is complete.";
  const home = "https://catalog.example.test/";
  await page.route(home, route => route.fulfill({
    contentType: "text/html",
    body: `<meta name="viewport" content="width=device-width">
      <main><button type="button">Open entry 1</button></main>
      <footer>${"Catalog information and terms. ".repeat(600)}</footer>
      <script>
        const button = document.querySelector("button");
        let opened = 0;
        button.onclick = () => {
          opened++;
          if (opened === ${count}) button.replaceWith("Catalog complete after " + opened + " entries.");
          else button.textContent = "Open entry " + (opened + 1);
        };
      </script>`,
  }));
  await page.addInitScript({ content });
  await page.goto(home);
  const send = <T>(req: ContentRequest): Promise<T> => page.evaluate(
    r => (window as unknown as { __safariScoutHandle: (r: ContentRequest) => T }).__safariScoutHandle(r), req);

  // Only the model is scripted. Every click needs the current WebKit observation,
  // and the unchanged URL, ref and action alone cannot indicate a loop.
  const entries: number[] = [];
  const sizes: number[] = [];
  const perTurn = { inputTokens: 1400, outputTokens: 55 };
  const provider: ProviderClient = {
    id: "anthropic",
    async *stream(req) {
      const view = req.messages.map(m => textOf(m.content)).join("\n");
      sizes.push(view.length);
      const next = /^(e\d+) button "Open entry (\d+)"/m.exec(view);
      if (next && entries.length < count) {
        entries.push(Number(next[2]));
        yield { type: "tool_call", id: String(sizes.length), name: "act", input: { actions: [{ type: "click", target: { ref: next[1] } }] } };
      } else {
        const completed = view.includes("Catalog complete after " + count + " entries.");
        yield { type: "tool_call", id: "finish", name: "finish", input: { completed, summary: completed ? "Catalog complete." : "Missing entry or completion evidence." } };
      }
      yield { type: "usage", usage: perTurn };
    },
  };

  const result = await runTask({
    provider, model: "claude-sonnet-5-5", goal, source: "panel", now: Date.now,
    settleMs: 0, markerLeadMs: 0,
    page: {
      snapshot: () => send({ type: "scout:snapshot", taskScope: true }),
      probe: target => send({ type: "scout:task-probe", target }),
      act: action => send({ type: "scout:task-act", action }),
      overlay: async () => {}, screenshot: async () => null, url: async () => page.url(),
      navigate: async () => { throw new Error("Unexpected navigation"); },
    },
    access: async () => parsePageAccess({}), admin: async () => [], confirm: async () => "deny",
    saveAlwaysAllow: async () => {}, setIcon: async () => {}, log: async () => {}, onEvent: () => {},
  });
  expect(result.status, result.summary).toBe("done");
  expect(entries).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  expect(sizes).toHaveLength(count + 1);
  // Includes the goal, action results, recent history and page, even near the end.
  expect(Math.max(...sizes.slice(1))).toBeLessThan(8_000);
  expect(result.usage.inputTokens).toBe(perTurn.inputTokens * (count + 1));
  expect(result.usage.outputTokens).toBe(perTurn.outputTokens * (count + 1));
  expect(result.usage.estimatedUsd).toBeCloseTo(0.74035, 5);
  await expect(page.locator("main")).toHaveText("Catalog complete after 220 entries.");
});
