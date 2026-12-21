import type { Page } from "@playwright/test";
import { sseText, withWorker } from "./worker";

export const PAGE = { url: "https://shop.test/a", title: "Test shop", text: "Widget costs $10." };
export const GOOD_KEY = "sk-ant-test-synthetic-GOODKEY-0000";

export async function openPopup(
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
          executeScript: async (inj: { func?: (...a: unknown[]) => unknown; args?: unknown[] }) => {
            const a = inj.args ?? [];
            // Run the mic fallback in the test page with the stubbed recognizer.
            if (inj.func && /^pageListen/.test(inj.func.name)) {
              g.__pageCalls = ((g.__pageCalls as number) ?? 0) + 1;
              g.__inPage = true;
              try {
                return [{ result: inj.func(...a) }];
              } finally {
                g.__inPage = false;
              }
            }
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
  await page.route("**/icons/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: "" }));
  await page.route("https://api.anthropic.com/v1/models**", (r) =>
    r.fulfill({ status: r.request().headers()["x-api-key"] === GOOD_KEY ? 200 : 401, body: "{}" }),
  );
  await page.route("https://api.anthropic.com/v1/messages", (r) =>
    r.fulfill({ status: 200, contentType: "text/event-stream", body: sseText("The widget costs **$10**.") }),
  );
  await withWorker(page);
  await page.goto(opts.path ?? "/popup.html");
}
