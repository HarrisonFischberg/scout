import { describe, expect, it, vi } from "vitest";
import { nextRun, scheduleUrl, type Schedule } from "../../src/workflows/schedule";
import { tick, targetTab } from "../../src/workflows/scheduler";
import { LIBRARY, type SavedWorkflow } from "../../src/workflows/library";
import { parseDraft } from "../../src/workflows/draft";
import type { StorageArea } from "../../src/settings/settings";

const friday = new Date(2026, 11, 11, 9, 30).getTime();
const due: Schedule = { frequency: "daily", time: "09:30", weekday: 5, url: "https://shop.test/item", values: [], next: friday, open: false };
const w = { id: "1", name: "Check", revision: "r", steps: ["Read the page"], minutes: 5, review: false, schedule: due };

function memory(item: SavedWorkflow) {
  let current = [item];
  const store: StorageArea = {
    get: async () => ({ [LIBRARY]: structuredClone(current) }),
    set: async (items) => { current = structuredClone(items[LIBRARY] as SavedWorkflow[]); },
    clear: async () => { current = []; },
  };
  return { store, read: () => current[0]! };
}

describe("recurring workflows", () => {
  it("computes future local occurrences at exact boundaries and across weekends", () => {
    for (const [frequency, day, hour] of [["hourly", 11, 10], ["daily", 12, 9], ["weekdays", 14, 9], ["weekly", 18, 9]] as const) {
      expect(nextRun({ ...due, frequency }, friday)).toBe(new Date(2026, 11, day, hour, 30).getTime());
    }
    expect(() => nextRun({ ...due, time: "32:80" }, friday)).toThrow();
  });

  it("claims a due slot once despite overlapping wakes", async () => {
    const { store, read } = memory(w);
    const run = vi.fn(async () => "Completed");
    await Promise.all([tick(store, run, friday), tick(store, run, friday)]);
    await vi.waitFor(() => expect(read().schedule?.last).toBe("Completed"));
    expect(run).toHaveBeenCalledTimes(1);
    expect(read().schedule!.next).toBeGreaterThan(friday);
  });

  it("skips missed windows, paused runs and deleted schedules", async () => {
    const launch = vi.fn(async () => "Completed");
    const { store, read } = memory(w);
    await tick(store, launch, friday + 3600000);
    expect(read().schedule?.last).toContain("Skipped");
    await tick(memory({ ...w, checkpoint: { phase: "started", at: friday, index: 0 } }).store, launch, friday);
    await tick(memory({ ...w, schedule: undefined }).store, launch, friday);
    expect(launch).not.toHaveBeenCalled();
  });

  it("never uses a private tab or guesses between matching tabs", async () => {
    const query = vi.fn().mockResolvedValueOnce([{ id: 1, incognito: true, url: due.url }])
      .mockResolvedValueOnce([{ id: 2, url: due.url }, { id: 3, url: due.url }])
      .mockResolvedValueOnce([{ id: 4, url: due.url }]);
    vi.stubGlobal("browser", { tabs: { query } });
    try {
      expect(await targetTab(due)).toContain("closed");
      expect(await targetTab(due)).toContain("multiple");
      expect(await targetTab(due)).toBe(4);
    } finally { vi.unstubAllGlobals(); }
    expect(() => scheduleUrl("https://shop.test/cb?access_token=sample")).toThrow();
  });

  it("keeps AI output as editable steps only and ignores unauthorized fields", () => {
    const data = { name: "Check", steps: ["Find {{item}}"], schedule: due, run: true, timing: { ...due, frequency: "weekly" } };
    expect(parseDraft("```json\n" + JSON.stringify(data) + "\n```")).toEqual({
      name: data.name, steps: data.steps, timing: { frequency: "weekly", weekday: 5, time: "09:30" },
    });
    expect(() => parseDraft("malformed")).toThrow();
    expect(() => parseDraft(JSON.stringify({ ...data, steps: ["one\ntwo"] }))).toThrow();
  });
});
