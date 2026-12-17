import type { ParsedAction } from "../actions/vocabulary";
import type { Snapshot } from "../snapshot/snapshot";

// A bounded history of observations and proposals, independent of the number
// of steps in the task. Retain only local fingerprints, never previous pages,
// screenshots, URLs, or values typed by the user.
const MAX_PERIOD = 24;
const STALLED_ATTEMPTS = 8;

function fingerprint(value: unknown): number {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash;
}

function proposal(batch: readonly ParsedAction[]): number {
  // Narration, approval flags, wait durations and extra screenshots do not
  // change the effect of a batch. Invalid proposals never move the page.
  const actions = [];
  for (const parsed of batch) {
    if (!parsed.ok) break;
    const action = parsed.action;
    if (action.type !== "wait" && action.type !== "screenshot") actions.push(action);
  }
  return fingerprint(actions);
}

interface Turn {
  state: number;
  action: number;
}

export class LoopDetector {
  private readonly history: Turn[] = [];
  private stalled = 0;

  /** Check a model-proposed batch before dispatch. A message means stop.
   * Explicitly bounded, user-approved local visits are outside this loop. */
  check(snap: Snapshot, batch: readonly ParsedAction[]): string | undefined {
    // Same refs after navigation may refer to entirely different controls.
    // Text matters for paged readers, even when the Next button never changes.
    const state = fingerprint([snap.url, snap.scroll, snap.title, snap.elements, snap.text]);
    const history = this.history;
    this.stalled = history[history.length - 1]?.state === state ? this.stalled + 1 : 0;
    history.push({ state, action: proposal(batch) });
    if (history.length > 3 * MAX_PERIOD) history.shift();

    // Require three matching cycles, including the proposed last action.
    // A repeated prefix alone is normal when visiting different items from
    // the same menu. The next distinct selection must still get a chance.
    for (let period = 1; period * 3 <= history.length; period++) {
      let i = history.length - 1;
      const start = history.length - 2 * period;
      for (; i >= start; i--) {
        const a = history[i]!;
        const b = history[i - period]!;
        if (a.state !== b.state || a.action !== b.action) break;
      }
      if (i >= start) continue;
      return period === 1
        ? "Stopped: the same actions were proposed 3 times in a row."
        : "Scout stopped because the same " + period + "-step sequence kept returning to the same page states.";
    }
    if (this.stalled >= STALLED_ATTEMPTS) {
      return "Scout stopped after " + this.stalled + " attempts without a visible change to the page.";
    }
    return undefined;
  }
}
