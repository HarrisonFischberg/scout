import type { Page } from "@playwright/test";

// Part 2 harness: runs the real background worker (background.js) in the
// popup's page next to the panel, sharing the spec's `browser` stub. It wires
// runtime.sendMessage/onMessage and runtime.connect/onConnect the way Safari
// does between the panel and the worker: the panel is the sender, messages
// are copied, and ports deliver asynchronously. Call it after the spec's own
// addInitScript so it extends that stub. Run `npm run build` first.
//
// Test hooks on window: __scoutDropPorts() disconnects every port from the
// worker side (as when Safari unloads the worker page), and
// __scoutPortCount() says how many ports were opened. Every message the panel
// posts on a port is also logged to sessionStorage "__scoutPortLog" (kept
// across reloads) as { name, type, payload }.
export async function withWorker(page: Page): Promise<void> {
  await page.route("**/popup.html*", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.html", contentType: "text/html" }));
  await page.route("**/popup.js", (r) => r.fulfill({ path: "apple/Extension/Resources/popup.js", contentType: "text/javascript" }));
  await page.route("**/background.js", (r) => r.fulfill({ path: "apple/Extension/Resources/background.js", contentType: "text/javascript" }));
  await page.addInitScript(() => {
    type Fn = (...args: never[]) => unknown;
    const g = globalThis as unknown as Record<string, unknown>;
    const b = g.browser as Record<string, Record<string, unknown>> | undefined;
    if (!b) return;
    const runtime = (b.runtime ??= {});
    runtime.id ??= "scout-test";
    runtime.getURL ??= (p: string) => location.origin + "/" + p;
    b.permissions ??= { request: async () => false, getAll: async () => ({ origins: [] }), remove: async () => true };
    const id = runtime.id as string;
    const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

    let ready: () => void = () => undefined;
    const workerReady = new Promise<void>((r) => (ready = r));
    const messageListeners: Fn[] = [];
    const connectListeners: Fn[] = [];
    runtime.onMessage = {
      addListener: (f: Fn) => {
        messageListeners.push(f);
        ready();
      },
    };
    runtime.onConnect = { addListener: (f: Fn) => connectListeners.push(f) };
    runtime.sendMessage = async (m: unknown) => {
      await workerReady;
      for (const f of messageListeners) {
        const r = await (f as (m: unknown, s: unknown) => unknown)(copy(m), { id, url: location.href });
        if (r !== undefined) return copy(r);
      }
      return undefined;
    };

    const ports: Array<{ disconnect(): void }> = [];
    runtime.connect = ({ name }: { name: string }) => {
      const ends = [0, 1].map(() => ({ msg: [] as Fn[], disc: [] as Fn[] }));
      let alive = true;
      // Deliveries in send order, as real ports do. One setTimeout per message
      // is not enough: Chromium clamps nested timers to 4 ms, so a message sent
      // from deep in a timer chain can arrive after a later one.
      const inbox: Array<() => void> = [];
      let draining = false;
      const deliver = (f: () => void): void => {
        inbox.push(f);
        if (draining) return;
        draining = true;
        setTimeout(() => {
          draining = false;
          for (const g of inbox.splice(0)) g();
        }, 0);
      };
      const end = (i: number) => ({
        name,
        // The worker's end carries the panel as its sender.
        sender: i === 1 ? { id, url: location.href } : undefined,
        postMessage(m: unknown) {
          if (!alive) throw new Error("Attempting to use a disconnected port object");
          const c = copy(m);
          if (i === 0) {
            const logged = JSON.parse(sessionStorage.getItem("__scoutPortLog") ?? "[]") as unknown[];
            const env = c as { type?: string; payload?: unknown };
            logged.push({ name, type: env.type, payload: env.payload });
            sessionStorage.setItem("__scoutPortLog", JSON.stringify(logged));
          }
          deliver(() => {
            if (alive) for (const f of ends[1 - i]!.msg) (f as (x: unknown) => void)(c);
          });
        },
        disconnect() {
          if (!alive) return;
          alive = false;
          deliver(() => {
            for (const f of ends[1 - i]!.disc) (f as () => void)();
          });
        },
        onMessage: { addListener: (f: Fn) => ends[i]!.msg.push(f) },
        onDisconnect: { addListener: (f: Fn) => ends[i]!.disc.push(f) },
      });
      const panel = end(0);
      const worker = end(1);
      ports.push(worker);
      void workerReady.then(() => {
        for (const f of connectListeners) (f as (p: unknown) => void)(worker);
      });
      return panel;
    };
    g.__scoutDropPorts = () => {
      for (const p of ports) p.disconnect();
    };
    g.__scoutPortCount = () => ports.length;

    document.addEventListener("DOMContentLoaded", () => {
      const s = document.createElement("script");
      s.src = "background.js";
      document.head.appendChild(s);
    });
  });
}

export function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => "event: " + String(e.type) + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
}

export function sseText(text: string): string {
  return sse([
    { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}
