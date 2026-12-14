import { expect, it } from "vitest";
import type { OverlayRequest } from "../../src/content-api";
import { pageOverlay } from "../../src/server/page-overlay";

it("only the last panel closing on the waiting tab hides its badge, and reopening restores it", async () => {
  const sent: OverlayRequest[] = [];
  const overlay = pageOverlay(async (_, req) => { sent.push(req); });
  const first = overlay.watch(1);
  const other = overlay.watch(1);
  overlay.watch(2);
  await overlay.update(1, { type: "overlay:show", taskId: "coupons:1", state: "waiting" });
  first();
  other();
  overlay.watch(1);
  await overlay.update(1, { type: "overlay:hide" });
  expect(sent).toEqual([
    { type: "overlay:show", taskId: "coupons:1", state: "waiting", panelOpen: true },
    { type: "overlay:state", state: "waiting", panelOpen: false },
    { type: "overlay:state", state: "waiting", panelOpen: true },
    { type: "overlay:hide" },
  ]);
});

it("keeps Stop visible during background work and hides a question arriving after close", async () => {
  const sent: OverlayRequest[] = [];
  const overlay = pageOverlay(async (_, req) => { sent.push(req); });
  const close = overlay.watch(1);
  await overlay.update(1, { type: "overlay:show", taskId: "task", state: "running" });
  close();
  await overlay.update(1, { type: "overlay:state", state: "waiting" });
  await overlay.update(1, { type: "overlay:state", state: "running" });
  expect(sent).toEqual([
    { type: "overlay:show", taskId: "task", state: "running" },
    { type: "overlay:state", state: "waiting", panelOpen: false },
    { type: "overlay:state", state: "running" },
  ]);
});
