import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { runTask } from "../../src/agent/task";
import { parsePageAccess } from "../../src/permissions/gate";
import type { ContentRequest } from "../../src/content-api";

const content = buildSync({ entryPoints: ["src/content.ts"], bundle: true, write: false }).outputFiles[0]!.text;

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("mobile Safari visits 20 selected headlines and verifies every return after the list reorders", async ({ page }) => {
  const home = "https://news.example.test/";
  const urls = Array.from({ length: 20 }, (_, i) => "https://paper.example.test/story/" + i);
  let loads = 0;
  await page.route("https://**.example.test/**", route => {
    const url = route.request().url();
    const body = url === home
      ? `<base href="https://paper.example.test/">` + (loads++ % 2 ? [...urls].reverse() : urls)
        .map(u => `<a href="${new URL(u).pathname}">Headline ${u.split("/").pop()}</a>`).join("")
      : "<article>Live document in WebKit</article>";
    return route.fulfill({ contentType: "text/html", body });
  });
  await page.addInitScript({ content });
  await page.goto(home);
  const send = <T>(req: ContentRequest): Promise<T> => page.evaluate(
    r => (window as unknown as { __safariScoutHandle: (r: ContentRequest) => T }).__safariScoutHandle(r), req);
  const pages: string[] = [];
  let asks = 0, rounds = 0, shots = 0;
  const result = await runTask({
    provider: {
      id: "anthropic",
      async *stream() {
        rounds++;
        yield { type: "tool_call", id: "v", name: "visit_links", input: { refs: urls.map((_, i) => "e" + (i + 1)) } };
      },
    },
    goal: "Open twenty news stories, returning to this list after each.", model: "claude-sonnet-5-5", source: "panel", now: Date.now,
    page: {
      snapshot: () => send({ type: "scout:snapshot", taskScope: true }),
      probe: target => send({ type: "scout:task-probe", target }),
      act: action => send({ type: "scout:task-act", action }),
      overlay: async () => {}, screenshot: async () => { shots++; return null; }, url: async () => page.url(),
      navigate: async url => { await page.goto(url); pages.push(page.url()); },
    },
    access: async () => parsePageAccess({}), admin: async () => [],
    confirm: async () => { asks++; return "once"; },
    saveAlwaysAllow: async () => {}, setIcon: async () => {}, log: async () => {}, onEvent: () => {},
  });
  expect(result.status, result.summary).toBe("done");
  expect(pages).toEqual(urls.flatMap(u => [u, home]));
  expect([asks, rounds, shots]).toEqual([1, 1, 1]);
  expect(page.url()).toBe(home);
});
