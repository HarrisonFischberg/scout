import type { StorageArea } from "../settings/settings";
import { LIBRARY, change, library, type SavedWorkflow } from "./library";
import { nextRun, scheduleUrl, type Schedule } from "./schedule";

const ALARM = "scout-workflows";
const GRACE = 5 * 60_000;

export type Scheduled = SavedWorkflow & { schedule: Schedule };
export type Launch = (w: Scheduled) => Promise<string>;

/** Claim each occurrence in storage before any page work. Never replay a
 * missed interval or bypass an uncertain checkpoint after a worker restart. */
export async function tick(storage: StorageArea, launch: Launch, now = Date.now()): Promise<void> {
  const all = await library(storage);
  for (const w of all) {
    const due = w.schedule;
    if (!due || !Number.isFinite(due.next) || due.next > now || w.checkpoint) continue;
    try {
      const next = nextRun(due, now);
      const late = now - due.next > GRACE;
      let claimed: Scheduled | undefined;
      await change(storage, w.id, w.revision, (current) => {
        if (!current?.schedule || current.schedule.next !== due.next || current.checkpoint) return current;
        claimed = { ...current, schedule: { ...current.schedule, next, lastAt: now, last: late ? "Skipped while offline" : "Starting" } };
        return claimed;
      });
      if (late || !claimed) continue;
      const item: Scheduled = claimed;
      const finish = async (last: string) => change(storage, item.id, item.revision, (current) =>
        current?.schedule?.next === next ? { ...current, schedule: { ...current.schedule, last } } : current);
      // Don't block other schedules while a long task is running.
      void launch(item).then(finish, () => finish("Could not start. Check site access, model and consent.")).catch(() => undefined);
    } catch { /* A concurrent edit invalidates only this occurrence. */ }
  }
}

export async function targetTab(s: Schedule): Promise<number | string> {
  const url = scheduleUrl(s.url);
  const matching = (await browser.tabs.query({})).filter((t) => !t.incognito && t.url === url && t.id !== undefined);
  if (matching.length > 1) return "Skipped · multiple matching tabs";
  if (matching.length) return matching[0]!.id!;
  if (!s.open || !browser.tabs.create || !browser.tabs.get) return "Skipped · target tab closed";
  // Never open a scheduled page into a private window.
  const normal = (await browser.tabs.query({ active: true })).find((t) => t.incognito === false && t.windowId !== undefined);
  if (!normal) return "Skipped · no regular window";
  const tab = await browser.tabs.create({ url, active: false, windowId: normal.windowId });
  if (tab.id === undefined) return "Could not open page";
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const current = await browser.tabs.get(tab.id);
    if (current.incognito) break;
    if (current.status === "complete" && current.url === url) return tab.id;
  }
  return "Skipped · page redirected or did not load";
}

export function installScheduler(storage: StorageArea, launch: Launch): void {
  const alarms = browser.alarms;
  if (!alarms?.onAlarm) return;
  const wake = () => void tick(storage, launch).catch(() => undefined);
  const sync = async () => {
    const armed = (await library(storage)).some((w) => !!w.schedule);
    const existing = await alarms.get(ALARM);
    if (armed && !existing) await alarms.create(ALARM, { periodInMinutes: 1 });
    if (!armed && existing) await alarms.clear(ALARM);
  };
  const restore = () => void sync().then(wake).catch(() => undefined);
  alarms.onAlarm.addListener((a) => { if (a.name === ALARM) wake(); });
  browser.runtime.onStartup?.addListener(restore);
  browser.runtime.onInstalled?.addListener(restore);
  browser.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[LIBRARY]) void sync().catch(() => undefined);
  });
  restore();
}
