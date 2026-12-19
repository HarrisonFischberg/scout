// Per-tab panel state (Part 1): each tab remembers which conversation the
// Scout panel showed there and whether the panel was open. The popup reads and
// writes it directly, so it works even when the background worker is asleep;
// the worker also updates it from the panel port and drops closed tabs.
import { CHAT_START_KEY, HISTORY_KEY, type StorageArea } from "../settings/settings";
import { withLock } from "../settings/lock";
import { PRIVATE_CONVS_KEY, parsePrivateConvs } from "../settings/private-conversations";
import { dropAllDrafts, dropDraft } from "./draft";

export const TAB_STATE_KEY = "tabState";
export { PRIVATE_CONVS_KEY, parsePrivateConvs };

export interface TabState {
  conv: string;
  open: boolean;
  at: number;
}

export type TabStates = Record<string, TabState>;

type Store = Pick<StorageArea, "get" | "set" | "remove">;

/** Tabs without an id (tabs.query failed) share one slot. */
export const tabKey = (tabId: number | undefined): string => (tabId === undefined ? "none" : String(tabId));

export function newConversationId(now: number): string {
  return "c" + now.toString(36) + Math.random().toString(36).slice(2, 8);
}

// Stored data is untrusted input: malformed rows are dropped.
export function parseTabStates(raw: unknown): TabStates {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: TabStates = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const r = v as Partial<TabState> | null;
    if (r && typeof r.conv === "string" && r.conv && typeof r.at === "number") out[k] = { conv: r.conv, open: r.open === true, at: r.at };
  }
  return out;
}

export async function loadTabStates(storage: Store): Promise<TabStates> {
  const got = await storage.get(TAB_STATE_KEY);
  return parseTabStates(got[TAB_STATE_KEY]);
}

// The panel and the worker both change the tab state and the private list,
// often at the same moment (opening the panel on a new tab), so every change
// takes this lock. Order: this lock first, then the history lock, never the
// reverse (audit 2026-10-27).
const tabLock = <T>(fn: (assertHeld: () => void) => Promise<T>): Promise<T> => withLock(TAB_STATE_KEY, fn);

async function saveTabStates(storage: Store, states: TabStates): Promise<void> {
  await storage.set({ [TAB_STATE_KEY]: states });
}

// Entries saved before per-tab chats carry no `conv`. The conversation that
// was current then (since the last New chat) moves to the first tab that opens
// the panel, once; older entries stay hidden until they expire.
function adoptLegacyConversation(storage: Store, conv: string): Promise<void> {
  return withLock(HISTORY_KEY, (assertHeld) => adoptLegacy(storage, conv, assertHeld));
}

async function adoptLegacy(storage: Store, conv: string, assertHeld: () => void): Promise<void> {
  const got = await storage.get([HISTORY_KEY, CHAT_START_KEY]);
  assertHeld();
  const raw = got[HISTORY_KEY];
  if (!Array.isArray(raw)) return;
  const start = typeof got[CHAT_START_KEY] === "number" ? (got[CHAT_START_KEY] as number) : 0;
  let changed = false;
  const next = raw.map((e: unknown) => {
    const r = e as { at?: unknown; conv?: unknown } | null;
    if (r && typeof r === "object" && r.conv === undefined && typeof r.at === "number" && r.at >= start) {
      changed = true;
      return { ...r, conv };
    }
    return e;
  });
  if (changed) await storage.set({ [HISTORY_KEY]: next });
}

/** Deletes the history of private conversations: one tab's, or every tab's when `tabId` is undefined. */
async function dropPrivate(storage: Store, tabId: number | undefined, tabHeld: () => void): Promise<void> {
  // Capture the IDs before queueing for history. A tab number can be reused
  // while we wait, and a regular tab need not read the history at all.
  const all = parsePrivateConvs((await storage.get(PRIVATE_CONVS_KEY))[PRIVATE_CONVS_KEY]);
  const ids = new Set(tabId === undefined ? Object.values(all).flat() : all[tabKey(tabId)]);
  if (ids.size) await dropPrivateIds(storage, tabId, ids, tabHeld);
}

function dropPrivateIds(storage: Store, tabId: number | undefined, ids: Set<string>, tabHeld: () => void, retry = false): Promise<void> {
  return withLock(HISTORY_KEY, async (historyHeld) => {
    const got = await storage.get([PRIVATE_CONVS_KEY, HISTORY_KEY, TAB_STATE_KEY]);
    try {
      tabHeld();
      historyHeld();
    } catch (err) {
      // The outer lock may have expired first. Never wait for a new tab lock
      // while holding history. Retry once in the normal order with fresh data.
      if (retry) throw err;
      void tabLock((held) => dropPrivateIds(storage, tabId, ids, held, true)).catch(() => undefined);
      return;
    }
    const states = parseTabStates(got[TAB_STATE_KEY]);
    const all = parsePrivateConvs(got[PRIVATE_CONVS_KEY]);
    for (const k of tabId === undefined ? Object.keys(all) : [tabKey(tabId)]) {
      const remaining = (all[k] ?? []).filter((id) => !ids.has(id));
      if (remaining.length) all[k] = remaining;
      else delete all[k];
      // A reused tab must not inherit this ID if the next tab-state read stalls.
      if (ids.has(states[k]?.conv ?? "")) delete states[k];
      const slot = "private:" + k;
      if (ids.has(states[slot]?.conv ?? "")) delete states[slot];
    }
    const raw = got[HISTORY_KEY];
    const history = Array.isArray(raw) ? raw.filter((e: unknown) => !ids.has((e as { conv?: string } | null)?.conv ?? "")) : raw;
    await storage.set({
      [PRIVATE_CONVS_KEY]: all,
      ...(Array.isArray(raw) ? { [HISTORY_KEY]: history } : {}),
      [TAB_STATE_KEY]: states,
    });
  });
}

/** The conversation the panel shows on this tab, created on first use. `priv`: a Private Browsing tab. */
export function conversationForTab(storage: Store, tabId: number | undefined, now: number, priv = false): Promise<string> {
  // A missing ID gives us neither a unique private owner nor a close event.
  if (priv && tabId === undefined) return Promise.resolve(newConversationId(now));
  return tabLock(async (assertHeld) => {
    const got = await storage.get([TAB_STATE_KEY, PRIVATE_CONVS_KEY]);
    assertHeld();
    const states = parseTabStates(got[TAB_STATE_KEY]);
    const owners = parsePrivateConvs(got[PRIVATE_CONVS_KEY]);
    const key = tabKey(tabId);
    const slot = "private:" + key;
    const mine = owners[key] ?? [];
    const existing = states[key];
    if (priv) {
      const scoped = states[slot];
      if (scoped && mine.includes(scoped.conv)) return scoped.conv;
      // Migrate only explicitly owned chats from the old shared slot.
      const legacy = existing && mine.includes(existing.conv);
      const conv = legacy ? existing.conv : newConversationId(now);
      if (!legacy) owners[key] = [...mine, conv];
      states[slot] = { conv, open: existing?.open ?? false, at: now };
      await storage.set({ [TAB_STATE_KEY]: states, [PRIVATE_CONVS_KEY]: owners });
      return conv;
    }
    if (existing && !Object.values(owners).some(ids => ids.includes(existing.conv))) return existing.conv;
    const conv = newConversationId(now);
    await adoptLegacyConversation(storage, conv);
    assertHeld();
    states[key] = { conv, open: existing?.open ?? false, at: now };
    await saveTabStates(storage, states);
    return conv;
  });
}

/** "New chat": this tab gets a fresh conversation. Earlier entries stay in history until they expire (private ones until the tab closes). */
export async function startNewConversation(storage: Store, tabId: number | undefined, now: number, priv = false, branchFrom?: string): Promise<string> {
  return selectConversation(storage, tabId, newConversationId(now), now, priv, branchFrom);
}

/** This tab shows `conv` again (back to a coupon run's chat from its chip). */
export function reopenConversation(storage: Store, tabId: number | undefined, conv: string, now: number, priv = false): Promise<string> {
  return selectConversation(storage, tabId, conv, now, priv, conv);
}

function selectConversation(storage: Store, tabId: number | undefined, conv: string, now: number, priv: boolean, source?: string): Promise<string> {
  if (priv && tabId === undefined) {
    if (source !== undefined) return Promise.reject(new Error("That private chat is no longer available"));
    return Promise.resolve(conv);
  }
  return tabLock(async (assertHeld) => {
    const got = await storage.get([TAB_STATE_KEY, PRIVATE_CONVS_KEY]);
    assertHeld();
    const states = parseTabStates(got[TAB_STATE_KEY]);
    const key = tabKey(tabId);
    const all = parsePrivateConvs(got[PRIVATE_CONVS_KEY]);
    states[priv ? "private:" + key : key] = { conv, open: states[key]?.open ?? false, at: now };
    if (priv) {
      // Reopening or branching can finish after the tab closes. Never assign
      // the old private conversation to a new tab with the same number.
      const mine = all[key] ?? [];
      if (source !== undefined && !mine.includes(source)) throw new Error("That private chat is no longer available");
      if (!mine.includes(conv)) all[key] = [...mine, conv];
      await storage.set({ [TAB_STATE_KEY]: states, [PRIVATE_CONVS_KEY]: all });
    } else {
      if (source && Object.values(all).some(ids => ids.includes(source))) throw new Error("That private chat is no longer available");
      await saveTabStates(storage, states);
    }
    return conv;
  });
}

/** Records whether the panel is open on this tab. Creates the tab's slot if needed. */
export function setPanelOpen(storage: Store, tabId: number | undefined, open: boolean, now: number): Promise<void> {
  return tabLock(async (assertHeld) => {
    const states = await loadTabStates(storage);
    assertHeld();
    const key = tabKey(tabId);
    states[key] = { conv: states[key]?.conv ?? newConversationId(now), open, at: now };
    await saveTabStates(storage, states);
  });
}

export function forgetTab(storage: Store, tabId: number): Promise<void> {
  return tabLock(async (assertHeld) => {
    const key = tabKey(tabId);
    await Promise.all([
      dropPrivate(storage, tabId, assertHeld),
      ...[key, "regular:" + key, "private:" + key].map(slot => dropDraft(storage, slot).catch(() => undefined)),
    ]);
    const states = await loadTabStates(storage);
    assertHeld();
    if (!(tabKey(tabId) in states)) return;
    delete states[tabKey(tabId)];
    await saveTabStates(storage, states);
  });
}

/** Tab ids are reused after Safari restarts, so old mappings (and unsent drafts) are dropped at startup. */
export function clearTabStates(storage: Store): Promise<void> {
  return tabLock(async (assertHeld) => {
    await Promise.all([dropPrivate(storage, undefined, assertHeld), dropAllDrafts(storage).catch(() => undefined)]);
    assertHeld();
    await saveTabStates(storage, {});
  });
}
