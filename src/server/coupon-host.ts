// Find coupons host, run by the background worker. One run per tab (src/coupons/job.ts).
// The run used to live in the panel, so swiping the iPhone panel away ended it
// mid-way and left the page glowing (owner report 2026-10-19). Here it keeps
// going with the panel closed: the overlay and pointer stay on the page, and
// a reopened panel gets every event so far (coupons.status) and the rest live
// on its port, including a question still waiting for an answer.
import { AgentControl } from "../agent/control";
import { BridgeError, envelope, type MessageSender } from "../bridge/messages";
import type { PortLike } from "../bridge/port";
import type { OverlayRequest } from "../content-api";
import type { BrowserTarget, PageBrowser } from "../coupons/browser-read";
import { runCouponJob, type CouponEvent } from "../coupons/job";
import type { CouponPage } from "../coupons/tab-page";
import type { Provider } from "../keychain";
import type { BatchState } from "../coupons/finder";
import { formatMoney } from "../coupons/money";
import { ProviderError } from "../providers/errors";
import type { Effort, ProviderClient } from "../providers/types";
import { PRIVATE_CONVS_KEY, privateOwner } from "../settings/private-conversations";

/** No answer to "search again?" within this time counts as Stop here. */
export const ASK_TIMEOUT_MS = 120_000;

export interface CouponHostDeps {
  provider(p: Provider, model: string): Promise<ProviderClient>;
  page(tabId: number, opts: { aboveSheet: boolean; trace: (stage: string) => void }): Promise<CouponPage>;
  /** Why the tab's site may not be used (blocked in Settings or by the organization), or null. */
  blocked?(tabId: number): Promise<string | null>;
  tabs(windowId: number | undefined): PageBrowser;
  allowBrowser(pages: BrowserTarget[], trace: (stage: string) => void): Promise<boolean>;
  storage?: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
  overlay(tabId: number, req: OverlayRequest): Promise<unknown>;
  save(entry: { at: number; conv: string; privateTab?: string; question: string; answer: string; site?: string }): Promise<void>;
  now(): number;
  /**
   * Where each running run's progress is kept, so a worker that Safari
   * unloaded and started again can save what the run had found as a chat
   * (owner report 2026-10-28). The worker passes storage.session when Safari
   * has it, so nothing is left on disk after Safari quits.
   */
  progress?: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
  /** How long a finished run stays available for coupons.status. Default 2 minutes. */
  keepMs?: number;
  askTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export const COUPON_QUESTION = "Find the best coupon for this cart.";

/** One event on the port: flat fields (see `flat`), numbered per run. */
export type CouponWire = Record<string, unknown> & { kind: CouponEvent["kind"]; seq: number };

export interface CouponRunView {
  tab_id: number;
  started_at: number;
  /** The chat the run belongs to, where its summary is saved. */
  conv: string;
  /** Host of the store (the chats menu). */
  site?: string;
  events: CouponWire[];
  /** The question still waiting for an answer, if any. */
  prompt_id?: string;
  done: boolean;
}

/** Storage key of the running runs' progress (CouponHostDeps.progress). */
export const COUPON_PROGRESS_KEY = "couponProgress";

/** What a run had done so far: no page text, no page address. */
export interface CouponProgress {
  tab_id: number;
  incognito?: boolean;
  conv: string;
  site?: string;
  started_at: number;
  tried: number;
  best?: { code: string; saving: number; currency?: string };
  /** The run had applied its best code to the cart and gone on to check it at checkout. */
  phase?: "checkout";
}

/**
 * A run the worker lost (Safari unloaded it mid-run) and saved as a chat when
 * it started again. The panel on that tab shows it once.
 */
export interface LostCouponRun {
  conv: string;
  at: number;
  answer: string;
}

interface RunRecord extends CouponRunView {
  closed?: boolean;
  control: AgentControl;
  seq: number;
  pending?: { prompt_id: string; resolve: (more: boolean) => void };
  /** Settles once the run has ended and saved its summary. */
  finished?: Promise<void>;
  progress: CouponProgress;
}

let counter = 0;

interface StartCoupons {
  tab_id: number;
  window_id?: number;
  incognito?: boolean;
  provider: Provider;
  model: string;
  effort?: Effort;
  conv?: string;
  phone?: boolean;
  site?: string;
}

export class CouponHost {
  private readonly starting = new Map<number, AgentControl>();
  private readonly runs = new Map<number, RunRecord>();
  private readonly watchers = new Map<number, Set<Pick<PortLike, "postMessage">>>();
  private readonly lost = new Map<number, LostCouponRun>();
  private closedDuringRecovery: Set<number> | undefined = new Set();
  /** Progress writes, one at a time, after the runs a restarted worker lost are saved. */
  private writes: Promise<void>;
  /** Settles once runs lost by an earlier worker are saved as chats. The worker waits on it before status and list. */
  readonly ready: Promise<void>;

  constructor(private readonly deps: CouponHostDeps) {
    this.ready = this.recover().finally(() => { this.closedDuringRecovery = undefined; });
    this.writes = this.ready;
  }

  /**
   * Safari unloaded the worker during a run (owner report 2026-10-28: the
   * search went on, the reopened panel was empty and Chats had nothing). The
   * run cannot go on, but what it found is saved as a chat, and the panel on
   * that tab shows it.
   */
  private async recover(): Promise<void> {
    const store = this.deps.progress;
    if (!store) return;
    const got = await store.get(COUPON_PROGRESS_KEY).catch(() => ({}) as Record<string, unknown>);
    const runs = parseProgress(got[COUPON_PROGRESS_KEY]);
    if (!runs.length) return;
    await store.set({ [COUPON_PROGRESS_KEY]: {} }).catch(() => undefined);
    for (const p of runs) {
      // Only the original, still-open private tab may recover a private run.
      if (p.incognito) {
        const snapshot = await this.deps.storage?.get(PRIVATE_CONVS_KEY).catch(() => undefined);
        try {
          if (this.closedDuringRecovery?.has(p.tab_id) || !privateOwner(snapshot?.[PRIVATE_CONVS_KEY], String(p.tab_id)).has(p.conv)) continue;
        } catch {
          continue; // An unreadable private list must not stop other runs recovering.
        }
      }
      const at = Math.max(this.deps.now(), p.started_at);
      const answer = lostSummary(p);
      const owner = p.incognito ? { privateTab: String(p.tab_id) } : {};
      await this.deps.save({ at, conv: p.conv, ...owner, question: COUPON_QUESTION, answer, ...(p.site ? { site: p.site } : {}) }).catch(() => undefined);
      if (!this.closedDuringRecovery?.has(p.tab_id)) this.lost.set(p.tab_id, { conv: p.conv, at, answer });
    }
  }

  /** Writes every running run's progress (one write at a time). */
  private saveProgress(): Promise<void> {
    const store = this.deps.progress;
    if (!store) return Promise.resolve();
    this.writes = this.writes.then(async () => {
      const all: Record<string, CouponProgress> = {};
      for (const r of this.runs.values()) {
        // Older browsers fall back to local storage. Never leave a private
        // search there after the browser exits.
        if (r.done || r.closed || (r.progress.incognito && store === this.deps.storage)) continue;
        all[String(r.tab_id)] = r.progress;
      }
      await store.set({ [COUPON_PROGRESS_KEY]: all }).catch(() => undefined);
    });
    return this.writes;
  }

  private timer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms);
  }

  /** Ports that show a tab get its coupon events (after task.watch). */
  watch(port: Pick<PortLike, "postMessage">, tabId: number): () => void {
    let set = this.watchers.get(tabId);
    if (!set) this.watchers.set(tabId, (set = new Set()));
    set.add(port);
    return () => {
      set!.delete(port);
      if (set!.size === 0) this.watchers.delete(tabId);
    };
  }

  /** The run on a tab, running or recently finished, with every event so far. */
  status(tabId: number): { run?: CouponRunView; lost?: LostCouponRun } {
    const r = this.runs.get(tabId);
    if (r?.closed) return {};
    if (!r) {
      const lost = this.lost.get(tabId);
      return lost ? { lost } : {};
    }
    return { run: { tab_id: r.tab_id, started_at: r.started_at, conv: r.conv, ...(r.site ? { site: r.site } : {}), events: [...r.events], done: r.done, ...(r.pending ? { prompt_id: r.pending.prompt_id } : {}) } };
  }

  /** Every run kept (running or recently finished), without events: the chats menu. */
  list(): { runs: Array<Omit<CouponRunView, "events"> & { incognito?: boolean }> } {
    return {
      runs: [...this.runs.values()].filter((r) => !r.closed).map((r) => ({
        tab_id: r.tab_id,
        ...(r.progress.incognito ? { incognito: true } : {}),
        started_at: r.started_at,
        conv: r.conv,
        ...(r.site ? { site: r.site } : {}),
        done: r.done,
        ...(r.pending ? { prompt_id: r.pending.prompt_id } : {}),
      })),
    };
  }

  running(tabId: number): boolean {
    const r = this.runs.get(tabId);
    return this.starting.has(tabId) || (!!r && !r.done);
  }

  private emit(r: RunRecord, e: CouponEvent): void {
    if (r.closed) return;
    const wire: CouponWire = { ...flat(e), kind: e.kind, seq: ++r.seq, ...(e.kind === "trace" ? { at_ms: this.deps.now() - r.started_at } : {}) };
    // A reopened panel replays diagnostics stages too, with their time in the
    // run, so a report sent after closing the panel still shows where each code
    // came from (owner report 2026-10-19 began at attempt 26). Page URLs are not kept.
    if (e.kind !== "page") r.events.push(wire);
    if (e.kind === "attempt" || e.kind === "step") {
      if (e.kind === "attempt") track(r.progress, e);
      if (e.kind === "step" && e.phase) r.progress.phase = e.phase;
      void this.saveProgress();
    }
    const payload = { tab_id: r.tab_id, ...wire };
    for (const port of [...(this.watchers.get(r.tab_id) ?? [])]) {
      try {
        port.postMessage(envelope("coupons.event", payload));
      } catch {
        this.watchers.get(r.tab_id)?.delete(port);
      }
    }
  }

  /** Starts a run on a tab. The panel has already checked consent and the key. */
  async start(p: StartCoupons): Promise<{ started_at: number }> {
    if (this.running(p.tab_id)) throw new BridgeError("blocked-by-user", "Scout is already finding coupons on this tab.");
    // A tab may close while the worker is waking up, before a run exists.
    const control = new AgentControl();
    this.starting.set(p.tab_id, control);
    try {
      return await this.begin(p, control);
    } finally {
      if (this.starting.get(p.tab_id) === control) this.starting.delete(p.tab_id);
    }
  }

  private async begin(p: StartCoupons, control: AgentControl): Promise<{ started_at: number }> {
    const check = (): void => {
      if (control.isStopped) throw new BridgeError("blocked-by-user", "The search was stopped before it started.");
    };
    await this.ready;
    check();
    // Blocked sites are never read or acted on, the same rule as Scout mode (src/permissions/gate.ts).
    const blocked = await this.deps.blocked?.(p.tab_id);
    check();
    if (blocked) throw new BridgeError("blocked-by-user", blocked);
    const startedAt = this.deps.now();
    const site = p.site ? { site: p.site } : {};
    const r: RunRecord = {
      tab_id: p.tab_id,
      started_at: startedAt,
      conv: p.conv ?? "",
      ...site,
      events: [],
      done: false,
      control,
      seq: 0,
      progress: { tab_id: p.tab_id, conv: p.conv ?? "", ...(p.incognito ? { incognito: true } : {}), ...site, started_at: startedAt, tried: 0 },
    };
    const trace = (stage: string): void => {
      if (!control.isStopped) this.emit(r, { kind: "trace", stage });
    };
    let client: ProviderClient;
    let page: CouponPage;
    try {
      client = await this.deps.provider(p.provider, p.model);
      check();
      page = await this.deps.page(p.tab_id, { aboveSheet: p.phone === true, trace });
      check();
    } catch (err) {
      check();
      // Diagnostics say why (owner report 2026-10-26: "Could not reach this page" with no stages).
      trace("coupons:start-failed " + failReason(err));
      if (err instanceof BridgeError) throw err;
      // No permission, no key: say so, not "could not reach" (owner report 2026-10-27).
      if (err instanceof ProviderError) throw new BridgeError("unhandled", err.userMessage);
      throw new BridgeError("unhandled", "Could not reach this page. Reload it and try again.");
    }
    this.starting.delete(p.tab_id);
    this.runs.set(p.tab_id, r);
    this.lost.delete(p.tab_id);
    const overlay = (req: OverlayRequest): void => {
      void this.deps.overlay(p.tab_id, req).catch(() => trace("coupons:overlay-failed"));
    };
    overlay({ type: "overlay:show", taskId: "coupons:" + p.tab_id, state: "running" });
    void this.saveProgress();
    r.finished = runCouponJob({
      page,
      provider: client,
      model: p.model,
      ...(p.effort ? { effort: p.effort } : {}),
      control,
      tabs: this.deps.tabs(p.window_id),
      allowBrowser: (pages) => this.deps.allowBrowser(pages, trace),
      // Keep per-store code statistics separate from private browsing.
      ...(this.deps.storage && !p.incognito ? { storage: this.deps.storage } : {}),
      // Checked again once checkout opens: it can be on another site.
      ...(this.deps.blocked ? { blocked: () => this.deps.blocked!(p.tab_id) } : {}),
      askMore: (state, signal) => {
        overlay({ type: "overlay:state", state: "waiting" });
        return this.ask(r, state, signal).then((more) => {
          overlay({ type: "overlay:state", state: "running" });
          return more;
        });
      },
      emit: (e) => this.emit(r, e),
    })
      .then(
        (done) => done.summary,
        // A run that failed outright still ends as a chat, never as nothing.
        (err: unknown) => {
          trace("coupons:failed " + failReason(err));
          const summary = "Scout's coupon search stopped with an error. " + progressWords(r.progress) + " Tap Find coupons to try again.";
          this.emit(r, { kind: "done", status: "error", message: failReason(err), outcome: "error", summary, tone: "error", status_text: "", usage: { inputTokens: 0, outputTokens: 0 } });
          return summary;
        },
      )
      .then(async (summary) => {
        r.done = true;
        overlay({ type: "overlay:hide" });
        const owner = p.incognito ? { privateTab: String(p.tab_id) } : {};
        if (!r.closed) await this.deps.save({ at: this.deps.now(), conv: p.conv ?? "", ...owner, question: COUPON_QUESTION, answer: summary, ...(p.site ? { site: p.site } : {}) }).catch(() => undefined);
        await this.saveProgress();
      })
      .finally(() => {
        r.done = true;
        this.timer(() => {
          if (this.runs.get(p.tab_id) === r) this.runs.delete(p.tab_id);
        }, this.deps.keepMs ?? 120_000);
      });
    return { started_at: r.started_at };
  }

  private ask(r: RunRecord, state: BatchState, signal: AbortSignal): Promise<boolean> {
    const tried = state.tried;
    const check = state.checkpoint;
    const prompt_id = "more-" + (++counter).toString(36);
    return new Promise((resolve) => {
      let timeout: unknown;
      const done = (more: boolean): void => {
        if (r.pending?.prompt_id !== prompt_id) return;
        r.pending = undefined;
        signal.removeEventListener("abort", no);
        (this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(timeout);
        this.emit(r, { kind: "trace", stage: "coupons:more " + (more ? "yes" : "no") });
        this.emit(r, { kind: "answered", prompt_id });
        resolve(more);
      };
      const no = (): void => done(false);
      r.pending = { prompt_id, resolve: done };
      this.emit(r, { kind: "trace", stage: "coupons:ask-more tried=" + tried });
      this.emit(r, { kind: "ask", prompt_id, tried, ...(state.noTotal ? { noTotal: true } : {}), ...(check ? { seconds: check.seconds, ...(check.best ? { best: check.best } : {}) } : {}) });
      if (signal.aborted) return done(false);
      signal.addEventListener("abort", no, { once: true });
      timeout = this.timer(no, this.deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
    });
  }

  /** The panel's answer to "search again?". */
  answer(p: { tab_id: number; prompt_id: string; more: boolean }): { accepted: boolean } {
    const r = this.runs.get(p.tab_id);
    if (!r?.pending || r.pending.prompt_id !== p.prompt_id) return { accepted: false };
    r.pending.resolve(p.more);
    return { accepted: true };
  }

  /**
   * Stop, from the panel or from the overlay toast in the run's own tab. The
   * overlay goes at once, before the run winds down.
   */
  stop(tabId: number, sender?: { kind: "panel" | "content"; raw: MessageSender }): { ok: boolean } {
    if (sender?.kind === "content" && sender.raw.tab?.id !== tabId) throw new BridgeError("schema-error", "not this tab's run");
    const starting = this.starting.get(tabId);
    if (starting) {
      starting.stop();
      this.starting.delete(tabId);
      return { ok: true };
    }
    const r = this.runs.get(tabId);
    if (!r || r.done) return { ok: false };
    this.emit(r, { kind: "trace", stage: "ui:stop-click coupons" });
    r.control.stop();
    void this.deps.overlay(tabId, { type: "overlay:hide" }).catch(() => undefined);
    return { ok: true };
  }

  /** Delete all data: ends every run and waits until each has saved, so nothing is written after the wipe. */
  async stopAll(): Promise<void> {
    for (const control of this.starting.values()) control.stop();
    this.starting.clear();
    const runs = [...this.runs.values()];
    for (const r of runs) if (!r.done) this.stop(r.tab_id);
    // A run marked done may still be saving its summary, so every one is waited on.
    await Promise.all([this.ready, ...runs.map((r) => r.finished)]);
    await this.writes;
  }

  /** A closed tab ends its run. */
  stopForTab(tabId: number): void {
    this.starting.get(tabId)?.stop();
    this.starting.delete(tabId);
    this.closedDuringRecovery?.add(tabId);
    const r = this.runs.get(tabId);
    if (r?.progress.incognito) {
      r.closed = true;
      void this.saveProgress();
    }
    this.lost.delete(tabId);
    r?.control.stop();
  }
}

/** Keeps the run's count of codes tried and its best saving so far. */
function track(p: CouponProgress, e: Extract<CouponEvent, { kind: "attempt" }>): void {
  p.tried++;
  const a = e.attempt;
  if (a.accepted === false || a.saving === null || a.saving <= 0 || (p.best && p.best.saving >= a.saving)) return;
  p.best = { code: a.code, saving: a.saving, ...(e.currency ? { currency: e.currency } : {}) };
}

function progressWords(p: CouponProgress): string {
  if (p.tried === 0) return "No codes were tried yet.";
  const tried = "It tried " + p.tried + (p.tried === 1 ? " code" : " codes");
  return p.best ? tried + ". Best so far: " + p.best.code + ", saving " + formatMoney(p.best.saving, p.best.currency) + "." : tried + " and none saved anything yet.";
}

/** The chat's answer for a run the worker lost. */
export function lostSummary(p: CouponProgress): string {
  const checking = p.phase === "checkout" && p.best ? " It had applied " + p.best.code + " to your cart and was checking it at checkout." : "";
  return "Scout's coupon search stopped before it finished, because Safari closed Scout in the background. " + progressWords(p) + checking + " Check the discount box before you pay, and tap Find coupons to search again.";
}

// Stored data is untrusted input: malformed rows are dropped.
export function parseProgress(raw: unknown): CouponProgress[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: CouponProgress[] = [];
  for (const v of Object.values(raw as Record<string, unknown>)) {
    const r = v as Partial<CouponProgress> | null;
    if (!r || typeof r.tab_id !== "number" || typeof r.conv !== "string" || typeof r.started_at !== "number" || typeof r.tried !== "number") continue;
    if (r.incognito !== undefined && typeof r.incognito !== "boolean") continue;
    const b = r.best;
    const best = b && typeof b.code === "string" && typeof b.saving === "number" ? { code: b.code.slice(0, 64), saving: b.saving, ...(typeof b.currency === "string" ? { currency: b.currency.slice(0, 8) } : {}) } : undefined;
    out.push({
      tab_id: r.tab_id,
      conv: r.conv,
      ...(r.incognito ? { incognito: true } : {}),
      ...(typeof r.site === "string" ? { site: r.site } : {}),
      started_at: r.started_at,
      tried: Math.max(0, Math.floor(r.tried)),
      ...(best ? { best } : {}),
      ...(r.phase === "checkout" ? { phase: "checkout" as const } : {}),
    });
  }
  return out;
}

/** One event as flat port fields: the attempt row and usage are nested objects. */
function flat(w: CouponEvent): Record<string, unknown> {
  if (w.kind === "done") {
    const { usage, ...rest } = w;
    return { ...rest, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, ...(usage.webSearches ? { web_searches: usage.webSearches } : {}) };
  }
  return { ...w };
}

/** A short reason for diagnostics: the error's kind and words, with no page address. */
export function failReason(err: unknown): string {
  const kind = err instanceof BridgeError ? err.error : err instanceof Error ? err.name : typeof err;
  const words = err instanceof Error ? err.message : String(err ?? "");
  const clean = words.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "<url>").replace(/\s+/g, " ").trim().slice(0, 100);
  return clean ? kind + ": " + clean : kind;
}
