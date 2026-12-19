import { expect, it } from "vitest";
import { readSse } from "../../src/providers/sse";

it("reads a final UTF-8 frame without a blank line", async () => {
  const data = new TextEncoder().encode('data: {"text":"🌕"}');
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of data) c.enqueue(Uint8Array.of(b));
      c.close();
    },
  });
  const reader = readSse(stream);
  expect((await reader.next()).value).toEqual({ text: "🌕" });
  expect((await reader.next()).done).toBe(true);
  expect(stream.locked).toBe(false);
});

it("cancels a stalled body and releases the reader", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  await expect(readSse(stream, 10).next()).rejects.toThrow("timed out");
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});
