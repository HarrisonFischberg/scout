import { APPLE_MODEL } from "../../src/providers/apple";
import type { ChatRequest, ProviderClient, StreamEvent } from "../../src/providers/types";
import { ScoutServer, type StartRequest } from "../../src/server/engine";
import type { NumberedEvent } from "../../src/server/protocol";

export function client(id: "apple" | "anthropic", seen: ChatRequest[], text: string): ProviderClient {
  return {
    id,
    async *stream(req: ChatRequest) {
      seen.push(req);
      const out: StreamEvent[] = [{ type: "text", delta: text }, { type: "usage", usage: { inputTokens: 5, outputTokens: 2 } }, { type: "done" }];
      for (const ev of out) yield ev;
    },
  } as ProviderClient;
}

export function run(req: StartRequest, apple: ProviderClient, keyed: ProviderClient) {
  const asked: string[] = [];
  const saved: Array<{ question: string; answer: string }> = [];
  const s = new ScoutServer({
    provider: async (_p, model) => {
      asked.push(model);
      return model === APPLE_MODEL ? apple : keyed;
    },
    tools: async () => [],
    save: async (e) => void saved.push(e),
    now: () => 1,
  });
  s.start(req);
  return new Promise<{ events: NumberedEvent[]; asked: string[]; saved: typeof saved }>((resolve) => {
    const events: NumberedEvent[] = [];
    s.subscribe(req.message_id, 0, (n) => {
      events.push(n);
      if (n.event.kind === "done" || n.event.kind === "error") setTimeout(() => resolve({ events, asked, saved }), 0);
    });
  });
}
