// Run after npm run build:release. Optional arguments are resource directories
// to compare. Use matching builds and interleave samples to limit warmup bias.
// All pages, credentials, and API results are synthetic. Nothing leaves WebKit.
import { webkit } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const dirs = process.argv.slice(2);
if (!dirs.length) dirs.push("apple/Extension/Resources");
const delay = 35;
const rounds = 11;
const builds = await Promise.all(dirs.map(async (dir) => ({
  dir,
  html: await readFile(join(dir, "popup.html")),
  js: await readFile(join(dir, "popup.js")),
})));

function install({ returning, delay }) {
  const data = {
    settings: { provider: "anthropic", model: "claude-haiku-5-5", effort: "high", retention: "7" },
    modelMigration: "haiku-5-5-high",
    history: [],
  };
  if (returning) {
    data.keyHint = { anthropic: true };
    data.tabState = { 1: { conv: "synthetic", at: Date.now(), open: false } };
  }
  let calls = 0;
  const bridge = (action) => async (...args) => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return action(...args);
  };
  window.browser = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener() {} },
      sendNativeMessage: bridge((_, m) => m.type === "keychain.get" && m.account === "anthropic"
        ? { ok: true, value: "sk-ant-test-synthetic" } : { ok: true }),
    },
    tabs: { query: bridge(() => [{ id: 1, url: "https://shop.test/cart", title: "Synthetic shop", active: true }]) },
    permissions: { getAll: async () => ({ origins: [] }) },
    storage: { local: {
      get: bridge((k) => Object.fromEntries([].concat(k).filter((x) => x in data).map((x) => [x, data[x]]))),
      set: bridge((items) => Object.assign(data, items)),
    } },
  };
  const watch = new MutationObserver(() => {
    const field = document.querySelector("#question");
    if (!field || field.disabled || !field.getClientRects().length) return;
    window.shown = { ms: performance.now(), calls };
    watch.disconnect();
  });
  watch.observe(document, { attributes: true, attributeFilter: ["hidden"], childList: true, subtree: true });
}

const browser = await webkit.launch();
try {
  for (const returning of [false, true]) {
    const samples = new Map(builds.map((b) => [b, []]));
    for (let i = 0; i < rounds; i++) {
      for (const build of i % 2 ? [...builds].reverse() : builds) {
        const page = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
        await page.addInitScript(install, { returning, delay });
        await page.route("**/*", (route) => {
          const url = route.request().url();
          if (url === "http://panel.test/popup.html") return route.fulfill({ body: build.html, contentType: "text/html" });
          if (url === "http://panel.test/popup.js") return route.fulfill({ body: build.js, contentType: "text/javascript" });
          return route.abort();
        });
        await page.goto("http://panel.test/popup.html");
        await page.waitForFunction(() => window.shown, undefined, { timeout: 5000 });
        samples.get(build).push(await page.evaluate(() => window.shown));
        await page.close();
      }
    }
    for (const [build, values] of samples) {
      const median = (key) => values.map((v) => v[key]).sort((a, b) => a - b)[Math.floor(rounds / 2)];
      console.log(JSON.stringify({
        dir: build.dir, tab: returning ? "returning" : "new", rounds, bridgeDelayMs: delay,
        panelBytes: build.html.length + build.js.length,
        medianVisibleMs: median("ms"), medianCallsByVisible: median("calls"),
      }));
    }
  }
} finally {
  await browser.close();
}
