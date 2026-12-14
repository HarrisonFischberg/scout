import type { OverlayRequest } from "../content-api";

/** One overlay per tab. A waiting run keeps its heartbeat and pending question
 * when the popup closes, but the page should no longer show the waiting pill.
 * Queue transitions so a slow injection cannot undo a later close or hide. */
export function pageOverlay(send: (tabId: number, request: OverlayRequest) => Promise<unknown>) {
  const panels = new Map<number, number>();
  const waiting = new Set<number>();
  const pending = new Map<number, Promise<unknown>>();

  function update(tabId: number, request: OverlayRequest): Promise<unknown> {
    if (request.type === "overlay:show" || request.type === "overlay:state") {
      if (request.state === "waiting") {
        waiting.add(tabId);
        request = { ...request, panelOpen: panels.has(tabId) };
      } else waiting.delete(tabId);
    } else if (request.type === "overlay:hide") waiting.delete(tabId);

    const next = (pending.get(tabId) ?? Promise.resolve()).then(() => send(tabId, request));
    const settled = next.catch(() => undefined);
    pending.set(tabId, settled);
    void settled.then(() => {
      if (pending.get(tabId) === settled) pending.delete(tabId);
    });
    return next;
  }

  function refresh(tabId: number): void {
    if (waiting.has(tabId)) void update(tabId, { type: "overlay:state", state: "waiting" }).catch(() => undefined);
  }

  function watch(tabId: number): () => void {
    const count = panels.get(tabId) ?? 0;
    panels.set(tabId, count + 1);
    if (!count) refresh(tabId);
    return () => {
      const left = (panels.get(tabId) ?? 1) - 1;
      if (left) panels.set(tabId, left);
      else {
        panels.delete(tabId);
        refresh(tabId);
      }
    };
  }

  return { update, watch };
}
