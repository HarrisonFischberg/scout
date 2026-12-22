import { MAX_EXTRA_TABS } from "../chat/tabs";
import { blockedBy } from "../permissions/gate";
import { readTab, type GatherDeps, type TabRead } from "./gather";

export interface ComparisonTab { id: number; url: string; visit: boolean }

/** The panel closes on the first switch. Finish the read in the worker, never
 * persist page text and never take focus back if the user left the sequence. */
export async function foregroundComparison(
  selected: ComparisonTab[], deps: GatherDeps, activate: (id: number) => Promise<unknown>, signal: AbortSignal,
) {
  const first = selected[0];
  if (!first || first.visit || selected.length < 2 || selected.length > MAX_EXTRA_TABS + 1 ||
      new Set(selected.map(t => t.id)).size !== selected.length || !deps.access.readCurrent) return;
  const origin = await deps.tab(first.id);
  if (!origin?.active) return;
  const valid = async (t: ComparisonTab, active = false) => {
    const live = await deps.tab(t.id);
    return live && live.windowId === origin.windowId && !!live.incognito === !!origin.incognito &&
      live.url === t.url && !blockedBy(t.url, deps.access, deps.admin) && (!active || live.active);
  };
  const expectedUrls = new Map(selected.map(t => [t.id, t.url]));
  const results = new Map<number, TabRead>();
  let focused = first;
  try {
    for (const t of selected) {
      if (signal.aborted || !await valid(t) || !await valid(focused, true)) return;
      if (t.visit) {
        await activate(t.id);
        focused = t;
        // Safari can resolve update while the selected page is still waking.
        await new Promise(resolve => setTimeout(resolve, 300));
        if (!await valid(t, true) || signal.aborted) return;
      }
      const read = await readTab(t.id, { ...deps, expectedUrls });
      if (!read.page) return;
      results.set(t.id, read);
    }
  } finally {
    if (focused !== first && (await deps.tab(focused.id))?.active && await valid(first)) await activate(first.id);
  }
  if (!await valid(first, true) || !(await Promise.all(selected.map(t => valid(t)))).every(Boolean) || signal.aborted) return;
  const ordered = selected.map(t => results.get(t.id)!);
  return {
    pages: ordered.map(r => r.page!),
    shared: ordered.map(({ shared: { title, host, status } }) => ({ title, host, status })),
  };
}
