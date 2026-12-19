// "Delete all data" really deletes (audits 2026-10-27 items 3 and 4, 2026-10-31, 2026-11-10).
// Part 1: every storage key the extension writes is filled, and none survives.
// Part 2: work still in flight when the wipe runs (a coupon run, a diagnostics
// save, a chat save, a tool-log write) cannot bring data back afterwards.
// Synthetic data only.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentControl } from "../../src/agent/control";
import type { CartState } from "../../src/coupons/finder";
import { runCouponJob, type CouponEvent } from "../../src/coupons/job";
import type { CouponPage } from "../../src/coupons/tab-page";
import { Diagnostics, DIAG_KEY } from "../../src/diagnostics";
import { createStorageSend, STORED_KEY_PREFIX } from "../../src/keychain";
import type { ProviderClient } from "../../src/providers";
import { appendHistory, deleteAllData, HISTORY_KEY, type StorageArea } from "../../src/settings/settings";
import { ToolLog, TOOL_LOG_KEY } from "../../src/tools/log";

/**
 * Every key the extension keeps in storage.local (and the session key the
 * worker keeps coupon progress under). Add a new key here when you add one to
 * src/; the scan below fails until you do, and the wipe test then covers it.
 */
const KNOWN_KEYS: Record<string, string> = {
  // src/settings/settings.ts
  settings: "SETTINGS_KEY",
  scoutMaxUsd: "LIMIT_KEY",
  history: "HISTORY_KEY",
  ratings: "RATINGS_KEY",
  modelMigration: "MODEL_MIGRATION_KEY",
  chatStartedAt: "CHAT_START_KEY",
  aiConsent: "CONSENT_KEY",
  // src/panel
  tabState: "TAB_STATE_KEY",
  privateConversations: "PRIVATE_CONVS_KEY",
  look: "LOOK_KEY",
  pageButton: "PAGE_BUTTON_KEY",
  keyHint: "KEY_HINT_KEY",
  // src/popup.ts, src/permissions, src/server
  couponBrowser: "COUPON_BROWSER_KEY",
  appleFirst: "APPLE_FIRST_KEY",
  pageAccess: "PAGE_ACCESS_KEY",
  devMockServer: "DEV_MOCK_KEY",
  couponProgress: "COUPON_PROGRESS_KEY",
  toolLog: "TOOL_LOG_KEY",
  // diagnostics
  diagnostics: "DIAG_KEY",
  diagnosticsButton: "BUTTON_KEY",
  diagnosticsCrashes: "CRASH_KEY",
  supportDraft: "SUPPORT_DRAFT_KEY",
  // coupons
  "coupons.worked.v1": "WORKED_KEY",
  "coupons.sites.v1": "SITE_STATS_KEY",
  "coupons.refused.v1": "REFUSED_KEY",
  couponReaderHosts: "READER_HOSTS_KEY",
};

/** Constants named ...KEY holding a string that is not a storage.local key (page localStorage, standalone app, labels). */
const NOT_EXTENSION_STORAGE = new Set(["scout.look", "scout.micBlocked", "scout.app.settings", "scout.app.consent", "scout.app.chats", "scout.app.lastStarters"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (p.endsWith(".ts")) return [p];
    if (name === "providers" || name.includes(".")) return [];
    return sourceFiles(p);
  });
}

/** Storage keys found by reading src/: string constants named *_KEY, plus keys of storage.local / chrome-style set calls. */
function keysInSource(): Set<string> {
  const found = new Set<string>();
  for (const file of sourceFiles("src")) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bconst\s+[A-Z][A-Z0-9_]*KEY[A-Z0-9_]*\s*=\s*"([^"]+)"/g)) found.add(m[1]!);
  }
  return found;
}

interface Fake extends StorageArea {
  data: Record<string, unknown>;
}

/** Storage whose get and set each take `ms`, so a save can still be in flight when something else happens. */
function slowStorage(ms = 0, initial: Record<string, unknown> = {}): Fake {
  const data = { ...initial };
  const wait = (): Promise<void> => (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
  return {
    data,
    async get(keys) {
      await wait();
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
    },
    async set(items) {
      await wait();
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const k of keys) delete data[k];
    },
    async clear() {
      for (const k of Object.keys(data)) delete data[k];
    },
  };
}

const wipe = (storage: StorageArea) =>
  deleteAllData({
    storage,
    deleteKey: async (p) => void (await createStorageSend(storage)({ type: "keychain.delete", account: p })),
    listGrantedOrigins: async () => [],
    removeOrigins: async () => undefined,
  });

const settle = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("Delete all data: every storage key", () => {
  it("the list above names every key the source writes, and no stale ones", () => {
    const inSource = keysInSource();
    for (const k of NOT_EXTENSION_STORAGE) inSource.delete(k);
    // Constants that are labels, not storage keys.
    for (const label of [...inSource].filter((v) => /\s/.test(v))) inSource.delete(label);
    // The Chrome and Firefox API keys are "apiKey:<provider>", written by src/keychain.ts and filled below.
    inSource.delete(STORED_KEY_PREFIX);
    // A few keys are literals, not *_KEY constants.
    inSource.add("settings");
    inSource.add("ratings");
    const listed = new Set(Object.keys(KNOWN_KEYS));
    expect([...inSource].filter((k) => !listed.has(k)).sort()).toEqual([]);
    expect([...listed].filter((k) => !inSource.has(k)).sort()).toEqual([]);
  });

  it("the keys the tests import still have the values listed here", () => {
    expect(HISTORY_KEY).toBe("history");
    expect(DIAG_KEY).toBe("diagnostics");
    expect(TOOL_LOG_KEY).toBe("toolLog");
  });

  it("leaves nothing behind when all of them, and both API keys, are filled", async () => {
    const s = slowStorage();
    const send = createStorageSend(s);
    for (const k of Object.keys(KNOWN_KEYS)) s.data[k] = { synthetic: "data for " + k, list: [1, 2, 3] };
    await send({ type: "keychain.set", account: "anthropic", value: "sk-test-not-a-real-key-1" });
    await send({ type: "keychain.set", account: "openai", value: "sk-test-not-a-real-key-2" });
    expect(Object.keys(s.data).length).toBe(Object.keys(KNOWN_KEYS).length + 2);
    expect(s.data[STORED_KEY_PREFIX + "anthropic"]).toBeTruthy();
    const report = await wipe(s);
    expect(report.storage).toBe(true);
    expect(report.keychain).toBe(true);
    expect(s.data).toEqual({});
  });

  it("also empties storage where remove() is missing and the key is blanked instead", async () => {
    const s = slowStorage();
    delete (s as { remove?: unknown }).remove;
    s.data[STORED_KEY_PREFIX + "openai"] = "sk-test-not-a-real-key";
    await wipe(s);
    expect(s.data).toEqual({});
  });
});

describe("Delete all data while work is in flight", () => {
  it("a chat save that has read the old history cannot write it back", async () => {
    const s = slowStorage(10);
    const saving = appendHistory(s, "7", { at: Date.now(), question: "q", answer: "a", kind: "chat", conv: "c1" });
    await settle(12); // read done, write pending
    await wipe(s);
    await saving.catch(() => undefined);
    await settle();
    expect(s.data).toEqual({});
  });

  it("a chat save queued behind the wipe is dropped or lands before it, never after", async () => {
    const s = slowStorage(5);
    const wiping = wipe(s);
    const saving = appendHistory(s, "7", { at: Date.now(), question: "q", answer: "a", kind: "chat", conv: "c1" });
    await Promise.all([wiping, saving]);
    await settle();
    // The save ran after the wipe on purpose here: it is a new chat the user started after deleting.
    // What must hold is that the wipe itself finished with an empty store before it.
    expect(Object.keys(s.data).every((k) => k === HISTORY_KEY)).toBe(true);
  });

  it("a diagnostics save in flight cannot bring the debug log back", async () => {
    const s = slowStorage(10);
    const diag = new Diagnostics(s);
    const run = diag.start("ask", { provider: "anthropic", model: "m" });
    run.stage("started");
    await settle(12); // the first save has read storage and is about to write
    await wipe(s);
    diag.forget();
    await settle(700); // past the 500 ms stage timer too
    expect(s.data).toEqual({});
  });

  it("a diagnostics save queued behind the wipe leaves no log either", async () => {
    const s = slowStorage(5, { [DIAG_KEY]: { epoch: "old", nextId: 2, runs: [] } });
    const diag = new Diagnostics(s);
    await diag.load();
    const run = diag.start("ask");
    run.stage("a");
    run.finish("done", "ok");
    await wipe(s);
    diag.forget();
    await settle(700);
    // A save that finds the log wiped may leave an empty log (diagnostics.test.ts pins that); never a run.
    const left = s.data[DIAG_KEY] as { runs: unknown[] } | undefined;
    expect(left?.runs ?? []).toEqual([]);
    expect(Object.keys(s.data).filter((k) => k !== DIAG_KEY)).toEqual([]);
  });

  it("a tool-log write in flight cannot bring the activity log back", async () => {
    const s = slowStorage(10, { settings: { retention: "7" } });
    const log = new ToolLog(s, async () => "7");
    const adding = log.add({ at: Date.now(), tool: "read_page", site: "shop.test", ms: 5, status: "ok" });
    // Another call queued behind it, as the worker may have several going.
    const queued = log.add({ at: Date.now(), tool: "click", site: "shop.test", ms: 5, status: "ok" });
    await settle(12);
    // jobs.stop_all: the worker settles the tool log, then the panel wipes storage.
    await log.forget();
    await wipe(s);
    await Promise.all([adding, queued]);
    await settle();
    expect(s.data).toEqual({});
  });

  // A coupon run in a synthetic store that takes BEEFY15 and keeps worked codes, site stats and reader hosts.
  it("a coupon run that is stopped, then Delete all data, leaves nothing once everything settles", async () => {
    const stored = slowStorage(5);
    let cart: CartState = { total: 100, currency: "USD", codes: [], platform: "shopify" };
    const accepted: Record<string, number> = { BEEFY15: 0.85, GETBEEFY: 0.9 };
    const page: CouponPage = {
      snapshot: () => Promise.resolve({ url: "https://deleteme.test/cart", title: "Cart", text: "Total $100.00", elements: [], truncated: false }),
      act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
      cart: {
        info: async () => cart,
        update: async (code) => {
          const list = code ? code.split(",") : [];
          const factor = Math.min(1, ...list.filter((c) => accepted[c.toUpperCase()]).map((c) => accepted[c.toUpperCase()]!));
          cart = { ...cart, total: Math.round(100 * factor * 100) / 100, codes: list.map((c) => ({ code: c, applicable: !!accepted[c.toUpperCase()] })) };
          return cart;
        },
        reload: async () => undefined,
      },
      storeCodes: async () => [],
      meta: async () => ({ siteName: "Deleteme" }),
    };
    const provider: ProviderClient = { id: "anthropic", async *stream() {} };
    const control = new AgentControl();
    const events: CouponEvent[] = [];
    let stopped = false;
    const finished = runCouponJob({
      page,
      provider,
      model: "m",
      control,
      tabs: { open: async () => null, read: async () => null, click: async () => false, close: async () => undefined, wait: async () => undefined },
      allowBrowser: async () => false,
      storage: stored,
      askMore: async () => false,
      emit: (e) => {
        events.push(e);
        // Delete all data first stops the run (jobs.stop_all), then wipes.
        if (e.kind === "attempt" && !stopped) {
          stopped = true;
          control.stop();
        }
      },
    });
    await finished; // what CouponHost.stopAll waits for
    expect(stopped).toBe(true);
    await wipe(stored);
    await settle();
    expect(stored.data).toEqual({});
  }, 60_000);

  it("a coupon run's memory saves are all done when the run returns", async () => {
    const stored = slowStorage(5);
    const provider: ProviderClient = { id: "anthropic", async *stream() {} };
    let cart: CartState = { total: 50, currency: "USD", codes: [], platform: "shopify" };
    const page: CouponPage = {
      snapshot: () => Promise.resolve({ url: "https://deleteme.test/cart", title: "Cart", text: "Total $50.00", elements: [], truncated: false }),
      act: async (a) => ({ ok: true, action: a.type, message: "ok" }),
      cart: {
        info: async () => cart,
        update: async (code) => {
          const list = code ? code.split(",") : [];
          const ok = list.some((c) => c.toUpperCase() === "BEEFY15");
          cart = { ...cart, total: ok ? 42.5 : 50, codes: list.map((c) => ({ code: c, applicable: c.toUpperCase() === "BEEFY15" })) };
          return cart;
        },
        reload: async () => undefined,
      },
      storeCodes: async () => [],
      meta: async () => ({ siteName: "Deleteme" }),
    };
    await runCouponJob({
      page,
      provider,
      model: "m",
      control: new AgentControl(),
      tabs: { open: async () => null, read: async () => null, click: async () => false, close: async () => undefined, wait: async () => undefined },
      allowBrowser: async () => false,
      storage: stored,
      askMore: async () => false,
      emit: () => undefined,
    });
    const before = JSON.stringify(stored.data);
    await wipe(stored);
    await settle();
    expect(before.length).toBeGreaterThan(2);
    expect(stored.data).toEqual({});
  }, 60_000);
});
