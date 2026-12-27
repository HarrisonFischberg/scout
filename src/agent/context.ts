// Local, task-scoped page selection. Every ref and every excerpt comes from
// the current document. Previous observations are used only to score changes.
import { fencePage, unfence } from "../chat/prompt";
import { cleanUrl, redactSecrets } from "../context/clean";
import type { SnapElement, Snapshot } from "../snapshot/snapshot";
import type { TaskScreenshot } from "./task";

function safe(value: string): string {
  return unfence(redactSecrets(value)).replace(/<\s*\/?\s*user_goal[^>]*>/gi, "");
}

function describe(e: SnapElement, base: string): string {
  let link = "";
  if (e.href) {
    try {
      const url = new URL(e.href, base);
      if (/^https?:$/.test(url.protocol)) link = " → " + safe(url.host + url.pathname).slice(0, 110);
    } catch { /* Ignore malformed destinations. */ }
  }
  return safe(e.role + " " + JSON.stringify(e.name)
    + (e.type && SPECIAL_TYPES.test(e.type) ? " type=" + e.type : "")
    + (e.value !== undefined ? " value=" + JSON.stringify(e.value) : "")
    + (e.disabled ? " disabled" : "")
    + (e.required ? " required" : "")
    + (e.invalid ? " invalid=" + JSON.stringify(e.invalid) : "")
    + (e.expanded === undefined ? "" : e.expanded ? " expanded" : " collapsed")
    + (e.selected === undefined ? "" : e.selected ? " selected" : " unselected")
    + (e.choices ? " available=" + JSON.stringify(e.choices) : "")) + link;
}

/** Input types whose value has a set format or that Scout cannot fill; the model should know which it faces. */
const SPECIAL_TYPES = /^(date|time|datetime-local|month|week|number|range|email|tel|url|file|color)$/;

type Row = { text: string; score: number; order: number };

// Pick the most useful complete rows first, then restore reading order.
function select(rows: Row[], limit: number): string {
  const kept: Row[] = [];
  for (const row of rows.sort((a, b) => b.score - a.score || a.order - b.order)) {
    if (limit <= 0) break;
    if (row.text.length > limit && kept.length) continue;
    const text = row.text.length > limit ? row.text.slice(0, Math.max(0, limit - 1)).replace(/[\uD800-\uDBFF]$/, "") + "…" : row.text;
    kept.push({ ...row, text });
    limit -= text.length + 1;
  }
  return kept.sort((a, b) => a.order - b.order).map(row => row.text).join("\n");
}

export class AdaptiveContext {
  private readonly terms: string[];
  private readonly visual: boolean;
  private readonly pages = new Map<string, Set<string>>();
  private last?: { snap: Snapshot; baseline?: Set<string>; maxChars: number };

  constructor(goal: string) {
    const words = goal.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    this.terms = [...new Set(words.filter(w => w.length >= 2 && !/^(the|and|for|from|with|this|that|you|my|to|on|in|of|go|me|find|click|open|page|please)$/.test(w)))].slice(-24);
    this.visual = /\b(visual|appearance|image|photo|color|colour|screenshot|map|canvas|chart|video)\b/i.test(goal);
  }

  // The caller still enforces site capture permission. Avoid sending pixels
  // for each step when the controls are accessible and text is sufficient.
  wantScreenshot(snap: Snapshot, results: string): boolean {
    return !this.pages.size || this.visual || !snap.elements.length
      || /"action"\s*:\s*"(screenshot|scroll|scroll_to_element|drag)"|"ok"\s*:\s*false/.test(results)
      || snap.elements.every(e => !e.name.trim());
  }

  observation(snap: Snapshot, shot: TaskScreenshot | null, maxChars = 12_000): string {
    const url = safe(cleanUrl(snap.url));
    // A cheaper re-render before dispatch must still see the same changes.
    const previous = this.last?.snap === snap && maxChars < this.last.maxChars ? this.last.baseline : this.pages.get(url);
    this.last = { snap, baseline: previous, maxChars };
    const current = new Set<string>();
    const score = (line: string) => {
      current.add(line);
      const lower = line.toLowerCase();
      return (previous && !previous.has(line) ? 6 : 0)
        + this.terms.reduce((sum, term) => sum + (lower.includes(term) ? 5 : 0), 0);
    };
    const controls = snap.elements.map((e, order) => {
      const line = describe(e, snap.url);
      const priority = score(line) + (e.role === "link" ? 0 : 2)
        + (e.selected || e.expanded ? 3 : 0)
        + (/\b(menu|profile|account|settings|search|next|back)\b/i.test(e.name) ? 2 : 0);
      return { order, score: priority, text: e.ref + " " + line };
    });
    // Snapshots already contain serialized controls interspersed in the
    // article. Remove duplicate labels before splitting long paragraphs.
    const paragraphs = [...new Set(safe(snap.text)
      .replace(/\[(e\d+) [\w-]+(?:: [^\]\n]*)?\]/g, "[$1]")
      .split("\n").filter(line => !/^\s*(?:\[e\d+\]\s*)+$/.test(line))
      .flatMap(line => line.trim().match(/.{1,360}/gu) ?? []))];
    const prose = paragraphs.map((text, order) => ({ text, order, score: score(text) }));
    this.pages.delete(url);
    this.pages.set(url, current);
    if (this.pages.size > 4) this.pages.delete(this.pages.keys().next().value!);

    // Reserve room for both page text and controls. Reduce repeated views,
    // allowing either section to use space the other does not need.
    const budget = Math.max(0, Math.min(maxChars, previous ? 5_000 : 12_000) - 80);
    const proseLength = paragraphs.join("\n").length;
    const reserve = Math.min(Math.floor(budget * 0.35), proseLength);
    const elements = select(controls, budget - reserve);
    // Retain a short sample of stable prose. Changes and goal-related text
    // may use the entire available space on every turn.
    const relevant = previous ? prose.filter(row => row.score > 0 || row.order < 2) : prose;
    const text = select(relevant, budget - elements.length);
    const partial = snap.truncated || controls.length > (elements ? elements.split("\n").length : 0)
      || text.length < proseLength;
    const size = snap.viewport ? "Viewport: " + snap.viewport.width + " x " + snap.viewport.height + " CSS px. " : "";
    const img = shot ? "Screenshot: " + shot.width + " x " + shot.height + " px (coordinates refer to it)." : "No screenshot for this site.";
    const body = "Elements:\n" + elements + "\n\nPage text:\n" + text + (partial ? "\n[Partial view. Scroll or request a screenshot.]" : "");
    return size + img + "\n" + fencePage({ url, title: safe(snap.title).slice(0, 300), text: body }, Math.max(0, maxChars));
  }
}
