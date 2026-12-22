import type { Source } from "./sources";

// Kept out of history, share/copy, and provider messages. Only a live source
// chip can use the original text and tab. A match proves wording, not meaning.
type SharedPage = { text: string; tabId: number; url: string };
// Two generations bound page retention during long conversations without
// holding onto chips when the user clears a chat or switches threads.
let recent = new WeakMap<Source, SharedPage>();
let previous = new WeakMap<Source, SharedPage>();
let chars = 0;
export const sharedPages = {
  set(source: Source, page: SharedPage): void {
    if (chars + page.text.length > 500_000) {
      previous = recent;
      recent = new WeakMap();
      chars = 0;
    }
    if (page.text.length > 500_000) return;
    recent.set(source, page);
    chars += page.text.length;
  },
  get(source: Source): SharedPage | undefined {
    return recent.get(source) ?? previous.get(source);
  },
};

/** Longest unique verbatim phrase from a cited block. Don't guess on ties. */
export function matchingPhrase(claim: string, page: string): string | undefined {
  const source = page.replace(/\s+/g, " ");
  const text = claim.slice(0, 2000).replace(/\s+/g, " ");
  const numbers = text.match(/\d+(?:[.,]\d+)*/g) ?? [];
  const values = new Set(source.match(/\d+(?:[.,]\d+)*/g));
  if (numbers.some(n => !values.has(n))) return undefined;
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  for (let size = Math.min(18, words.length); size >= 4; size--) {
    const hits = new Set<string>();
    for (let i = 0; i <= words.length - size; i++) {
      const last = words[i + size - 1]!;
      const phrase = text.slice(words[i]!.index, last.index! + last[0].length);
      if (phrase.length < 18 || phrase.length > 160) continue;
      const start = source.indexOf(phrase);
      if (start < 0 || start !== source.lastIndexOf(phrase)) continue;
      if (/[\p{L}\p{N}]/u.test(source[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(source[start + phrase.length] ?? "")) continue;
      hits.add(phrase);
    }
    if (hits.size === 1) return [...hits][0];
    if (hits.size > 1) return undefined;
  }
  return undefined;
}

/** Self-contained for scripting.executeScript. Recheck URL and live text,
 * including inline markup. Do not alter the site's content or user selection. */
export function highlightPhrase(url: string, phrase: string): boolean {
  if (location.href !== url || !document.body || !phrase) return false;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const pieces: { node: Text; start: number; end: number }[] = [];
  let text = "";
  let block: Element | null = null;
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
    const node = next as Text;
    const parent = node.parentElement;
    if (!parent || !node.length || parent.closest("script,style,noscript,textarea,select,[hidden],[aria-hidden=true]")) continue;
    const group = parent.closest("p,li,div,section,article,td,th,h1,h2,h3,h4,h5,h6");
    if (block !== group) text += " ";
    block = group;
    const start = text.length;
    text += node.data;
    pieces.push({ node, start, end: text.length });
    if (text.length > 2_000_000 || pieces.length > 60_000) return false;
  }
  const pattern = phrase.split(" ").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const re = new RegExp(pattern, "g");
  const found = re.exec(text);
  if (!found || re.exec(text)) return false;
  const end = found.index + found[0].length;
  if (/[\p{L}\p{N}]/u.test(text[found.index - 1] ?? "") || /[\p{L}\p{N}]/u.test(text[end] ?? "")) return false;
  const first = pieces.find(p => p.end > found.index);
  const last = pieces.find(p => p.end >= end);
  if (!first || !last) return false;
  const range = document.createRange();
  range.setStart(first.node, found.index - first.start);
  range.setEnd(last.node, end - last.start);
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height || !CSS.highlights || typeof Highlight === "undefined") return false;
  const style = document.createElement("style");
  style.textContent = "::highlight(scout-passage) { background-color: #ffe26a; color: #202018; }";
  document.head.append(style);
  if (!style.sheet) { style.remove(); return false; }
  const mark = new Highlight(range);
  CSS.highlights.set("scout-passage", mark);
  first.node.parentElement?.scrollIntoView({ block: "nearest" });
  window.scrollBy({ top: range.getBoundingClientRect().top - innerHeight / 2, behavior: "instant" });
  window.setTimeout(() => {
    if (CSS.highlights.get("scout-passage") === mark) CSS.highlights.delete("scout-passage");
    style.remove();
  }, 12000);
  return true;
}
