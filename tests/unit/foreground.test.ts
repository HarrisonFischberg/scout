import { describe, expect, it } from "vitest";
import { foregroundComparison } from "../../src/context/foreground";
import { DEFAULT_PAGE_ACCESS } from "../../src/permissions/gate";

function fixture() {
  const selected = [1, 2, 3].map(id => ({ id, url: "https://example.test/" + id, visit: id === 2 }));
  const tabs = selected.map(t => ({ ...t, title: String(t.id), active: t.id === 1, windowId: 5, incognito: false }));
  const switches: number[] = [];
  const controller = new AbortController();
  const activate = async (id: number) => {
    switches.push(id);
    for (const t of tabs) t.active = t.id === id;
  };
  const deps = {
    tab: async (id: number) => tabs[id - 1] ?? null,
    extract: async (id: number) => ({ ...tabs[id - 1], text: "Content of page " + id }),
    access: { ...DEFAULT_PAGE_ACCESS }, admin: [],
  };
  return { tabs, switches, controller, deps, run: () => foregroundComparison(selected, deps, activate, controller.signal) };
}

describe("foreground comparison", () => {
  it("preserves source order and only visits unread tabs", async () => {
    const f = fixture();
    expect((await f.run())?.pages.map(p => p.title)).toEqual(["1", "2", "3"]);
    expect(f.switches).toEqual([2, 1]);
  });
  it("rejects cross-window and private tab changes before switching", async () => {
    for (const change of [{ windowId: 7 }, { incognito: true }]) {
      const f = fixture();
      Object.assign(f.tabs[1]!, change);
      expect(await f.run()).toBeUndefined();
      expect(f.switches).toEqual([]);
    }
  });
  it("does not steal focus after a user changes tabs", async () => {
    const f = fixture();
    const extract = f.deps.extract;
    f.deps.extract = async id => {
      if (id === 2) for (const t of f.tabs) t.active = t.id === 3;
      return extract(id);
    };
    expect(await f.run()).toBeUndefined();
    expect(f.switches).toEqual([2]);
  });
  it("cancels without sharing a partial comparison and returns to the original tab", async () => {
    const f = fixture();
    const extract = f.deps.extract;
    f.deps.extract = async id => {
      if (id === 2) f.controller.abort();
      return extract(id);
    };
    expect(await f.run()).toBeUndefined();
    expect(f.switches).toEqual([2, 1]);
  });
});
