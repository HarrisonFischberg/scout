// Mic fallback (owner bug report 2026-10-20): Safari on iPhone won't let the
// panel's own recognizer hear anything, so Scout listens from the web page
// instead. The recognizer runs in an injected function in the active tab
// (Safari asks once per site, "Allow <site> to use the microphone?"), and the
// panel polls it for text. Only the transcript leaves the page; no audio is
// kept, and nothing is sent to the AI provider until the user taps Send.
import { END_GRACE_MS, type ListenHandlers } from "./voice";

/** Runs a self-contained function in the tab and returns its result. */
export type RunInTab = <A extends unknown[], R>(func: (...args: A) => R, args: A) => Promise<R | undefined>;

export interface PageListenState {
  text: string;
  final: boolean;
  started: boolean;
  ended: boolean;
  error?: string;
}

/** How long Safari gets to show its microphone question and start. */
export const PAGE_START_TIMEOUT_MS = 15000;
export const POLL_MS = 250;

// The three functions below are injected into the page, so they use nothing
// from module scope.

/** Page side: starts a recognizer. Returns "ok" or an error code. */
export function pageListenStart(lang: string, token: string, generation?: number): string {
  const g = globalThis as unknown as Record<string, unknown>;
  type Rec = {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    onstart: (() => void) | null;
    onaudiostart: (() => void) | null;
    onresult: ((e: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
    onerror: ((e: { error: string }) => void) | null;
    onend: (() => void) | null;
    start(): void;
    stop(): void;
    abort(): void;
  };
  // Safari can execute injected calls out of order. Keep only a numeric
  // watermark after teardown so a delayed start cannot reopen the mic.
  if (generation !== undefined) {
    if (generation <= Number(g.__scoutListenGeneration ?? 0)) return "aborted";
    g.__scoutListenGeneration = generation;
  }
  const old = g.__scoutListen as { rec?: Rec } | undefined;
  try {
    old?.rec?.abort();
  } catch {
    // Already ended.
  }
  const C = (g.SpeechRecognition ?? g.webkitSpeechRecognition) as (new () => Rec) | undefined;
  if (!C) return "unsupported";
  const s: { token: string; text: string; final: boolean; started: boolean; ended: boolean; error?: string; rec?: Rec } = {
    token,
    text: "",
    final: false,
    started: false,
    ended: false,
  };
  let rec: Rec;
  try {
    rec = new C();
  } catch {
    return "unsupported";
  }
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;
  rec.onstart = rec.onaudiostart = () => {
    s.started = true;
  };
  rec.onresult = (e) => {
    s.started = true;
    let text = "";
    let final = true;
    for (let i = 0; i < e.results.length; i++) {
      const r = e.results[i];
      if (!r) continue;
      text += r[0].transcript;
      if (!r.isFinal) final = false;
    }
    s.text = text.replace(/\s+/g, " ").trim();
    s.final = final;
  };
  rec.onerror = (e) => {
    if (e.error !== "aborted") s.error = e.error;
  };
  rec.onend = () => {
    s.ended = true;
  };
  s.rec = rec;
  g.__scoutListen = s;
  try {
    rec.start();
  } catch {
    delete g.__scoutListen;
    return "not-allowed";
  }
  return "ok";
}

/** Page side: what has been heard so far, or null when no listening is set up (the page reloaded). */
export function pageListenPoll(token: string): PageListenState | null {
  const g = globalThis as unknown as Record<string, unknown>;
  const s = g.__scoutListen as (PageListenState & { token: string }) | undefined;
  if (!s || s.token !== token) return null;
  // No object spread: a lowered build would call a helper the page doesn't have.
  const out: PageListenState = { text: s.text, final: s.final, started: s.started, ended: s.ended };
  if (s.error) out.error = s.error;
  // Return the final snapshot once without leaving a transcript in the tab.
  if (s.ended) delete g.__scoutListen;
  return out;
}

/** Page side: stops (keeps the text) or aborts, and forgets the recognizer once ended. */
export function pageListenStop(abort: boolean, token: string, generation?: number): void {
  const g = globalThis as unknown as Record<string, unknown>;
  if (generation !== undefined && generation > Number(g.__scoutListenGeneration ?? 0)) {
    g.__scoutListenGeneration = generation;
  }
  const s = g.__scoutListen as { token: string; rec?: { stop(): void; abort(): void } } | undefined;
  if (!s || s.token !== token) return;
  try {
    if (abort) s?.rec?.abort();
    else s?.rec?.stop();
  } catch {
    // Already ended.
  }
  if (abort) delete g.__scoutListen;
}

// Different listener instances can target the same tab. Use the panel
// creation time plus monotonic elapsed time, breaking ties within a tick.
let lastGeneration = 0;

/** Listens through the web page; same shape as Listener in voice.ts. */
export class PageListener {
  private session = 0;
  private token = "";
  private generation = 0;
  private pollDeadline: ReturnType<typeof setTimeout> | undefined;
  private handlers: ListenHandlers | null = null;
  private poller: ReturnType<typeof setInterval> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private lastText = "";
  private stopping = false;

  constructor(private readonly run: RunInTab, private readonly lang: string, private readonly startTimeoutMs = PAGE_START_TIMEOUT_MS) {}

  get active(): boolean {
    return this.handlers !== null;
  }

  start(handlers: ListenHandlers): void {
    this.cancel();
    const session = ++this.session;
    const token = crypto.randomUUID();
    const generation = Math.max(lastGeneration + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000));
    lastGeneration = generation;
    this.generation = generation;
    this.token = token;
    this.handlers = handlers;
    this.lastText = "";
    this.deadline = setTimeout(() => this.end(session, "no-start", true), this.startTimeoutMs);
    void this.run(pageListenStart, [this.lang, token, generation]).then(
      (code) => {
        // A delayed start can resolve after the deadline has cleared the listener.
        if (session !== this.session || !this.handlers) {
          if (code === "ok") void this.run(pageListenStop, [true, token, generation]).catch(() => undefined);
          return;
        }
        if (code !== "ok") return this.end(session, typeof code === "string" ? code : "page-unavailable", false);
        // Keep replies ordered, including the last poll which consumes the final text.
        this.poller = setInterval(() => {
          if (this.pollDeadline !== undefined) return;
          this.pollDeadline = setTimeout(() => this.end(session, "page-unavailable", true), PAGE_START_TIMEOUT_MS);
          void this.poll(session);
        }, POLL_MS);
      },
      () => this.end(session, "page-unavailable", false),
    );
  }

  private async poll(session: number): Promise<void> {
    let s: PageListenState | null | undefined;
    try {
      s = await this.run(pageListenPoll, [this.token]);
    } catch {
      s = undefined;
    }
    if (session !== this.session || !this.handlers) return;
    clearTimeout(this.pollDeadline);
    this.pollDeadline = undefined;
    if (!s || typeof s !== "object") return this.end(session, "page-unavailable", true);
    if (s.started && this.deadline !== undefined && !this.stopping) {
      clearTimeout(this.deadline);
      this.deadline = undefined;
    }
    const seen = s.text + (s.final ? "\u0000" : "");
    if (seen !== this.lastText) {
      this.lastText = seen;
      this.handlers.onText(s.text, s.final);
    }
    if (s.ended) this.end(session, s.error ?? (s.started || this.stopping ? undefined : "no-start"), false);
  }

  private end(session: number, error: string | undefined, abort: boolean): void {
    if (session !== this.session || !this.handlers) return;
    const handlers = this.handlers;
    this.clear();
    if (abort) void this.run(pageListenStop, [true, this.token, this.generation]).catch(() => undefined);
    handlers.onEnd(error);
  }

  private clear(): void {
    if (this.poller !== undefined) clearInterval(this.poller);
    if (this.deadline !== undefined) clearTimeout(this.deadline);
    clearTimeout(this.pollDeadline);
    this.pollDeadline = undefined;
    this.poller = this.deadline = undefined;
    this.handlers = null;
    this.stopping = false;
  }

  /** Stops listening and keeps what was heard; onEnd still fires. */
  stop(): void {
    if (!this.handlers) return;
    const session = this.session;
    this.stopping = true;
    void this.run(pageListenStop, [false, this.token, this.generation]).catch(() => undefined);
    if (this.deadline !== undefined) clearTimeout(this.deadline);
    // The next poll normally sees the end; if the page never answers, end anyway.
    this.deadline = setTimeout(() => this.end(session, undefined, true), END_GRACE_MS + POLL_MS);
  }

  /** Stops listening without a final onEnd. */
  cancel(): void {
    if (!this.handlers) return;
    this.session++;
    this.clear();
    void this.run(pageListenStop, [true, this.token, this.generation]).catch(() => undefined);
  }
}
