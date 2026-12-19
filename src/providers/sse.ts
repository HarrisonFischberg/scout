// Minimal Server-Sent Events reader: yields the parsed JSON `data:` payload.
export async function* readSse(body: ReadableStream<Uint8Array>, idleMs = 90_000): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      // Time only the network read. Consumers can pause between events.
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        void reader.cancel().catch(() => {});
      }, idleMs);
      const { value, done } = await reader.read().finally(() => clearTimeout(timer));
      if (expired) throw new Error("Provider stream timed out");
      // Some gateways omit the last blank line. The provider still has to
      // validate its terminal event before the turn is successful.
      buf += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data === "[DONE]") return;
        if (!data) continue;
        yield JSON.parse(data);
      }
      if (done) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
