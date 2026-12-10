// One retry policy for both providers' stream(): a busy provider (429, 529
// overloaded, other 5xx) or a dropped connection before anything came back
// gets up to two more tries, so a brief overload does not end the answer.
// Only while nothing has reached the caller: after any event (text, a tool
// call, a source, a step) a retry could repeat it, so the error stands.
import { ProviderError } from "./errors";
import type { StreamEvent } from "./types";

/** Tries after the first. */
export const MAX_RETRIES = 2;
/** Longest wait the provider may ask for (retry-after); a longer one fails as before. */
export const MAX_RETRY_WAIT_MS = 20_000;
/** First backoff without retry-after; doubled each try, then jittered 0.5x to 1.5x. */
export const RETRY_BASE_MS = 1_000;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Waits `ms`; settles early (resolved) when `signal` aborts, so Stop ends the wait at once. */
export const sleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** True for a failure another try may fix: busy, overloaded, server error, or no connection. Never key, billing, request or content errors. */
export function isRetryable(err: unknown): err is ProviderError {
  if (!(err instanceof ProviderError)) return false;
  if (err.code === "rate_limited" || err.code === "provider_unavailable" || err.code === "network") return true;
  // An overloaded or server error sent inside the stream, before any event.
  return err.code === "stream_error" && (err.status ?? 0) >= 500;
}

/** Milliseconds before try `retry` (0-based), or null when the provider asks for longer than the cap. */
export function retryDelay(err: ProviderError, retry: number, random: () => number = Math.random): number | null {
  if (err.retryAfterSeconds !== undefined) {
    const ms = err.retryAfterSeconds * 1000;
    // A rate limit that lifts later than the cap fails now, as it did before retries.
    if (ms > MAX_RETRY_WAIT_MS) return err.code === "rate_limited" ? null : backoff(retry, random);
    return ms;
  }
  return backoff(retry, random);
}

function backoff(retry: number, random: () => number): number {
  return Math.round(RETRY_BASE_MS * 2 ** retry * (0.5 + random()));
}

/** Why, for the debug log: the status or the code. Never the provider's text. */
function reason(err: ProviderError): string {
  return err.status ? String(err.status) : err.code;
}

/**
 * Runs `attempt` and passes its events on; retries a retryable failure that
 * came before the first event. Each retry is announced as a "retry" step (the
 * panel's step line, and the debug log). Abort (Stop) ends it at once.
 */
export async function* withRetry(
  attempt: () => AsyncGenerator<StreamEvent, void, void>,
  opts: { signal?: AbortSignal; sleep?: Sleep; random?: () => number } = {},
): AsyncGenerator<StreamEvent, void, void> {
  for (let retry = 0; ; retry++) {
    let yielded = false;
    try {
      for await (const ev of attempt()) {
        yielded = true;
        yield ev;
      }
      return;
    } catch (err) {
      if (yielded || opts.signal?.aborted || retry >= MAX_RETRIES || !isRetryable(err)) throw err;
      const wait = retryDelay(err, retry, opts.random);
      if (wait === null) throw err;
      yield { type: "progress", step: { step: "retry", detail: `${reason(err)}, try ${retry + 2} of ${MAX_RETRIES + 1} in ${Math.ceil(wait / 1000)}s` } };
      await (opts.sleep ?? sleep)(wait, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}
