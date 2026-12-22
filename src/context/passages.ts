// Search the cleaned document in memory, before the prompt's prefix limit.
// Keep adjacent passages for qualifying details (prices, exclusions, dates).
const BROAD = /\b(summari[sz]e|summary|overview|compare|translate|rewrite|entire|everything|all|every|key points|full text)\b/i;
const COMMON = /^(the|and|for|from|with|this|that|here|what|when|where|which|who|why|how|much|does|can|you|are|was|have|has|its|page|site|website|find|search|show|tell|about|please|there|any)$/;
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export function passages(text: string, query: string, limit = 6000, explicit = false): string {
  if (text.length <= limit || (!explicit && BROAD.test(query))) return text;
  const terms = [...new Set(words(query.slice(0, 1000)).filter(w => !COMMON.test(w) && (w.length >= 3 || /\d|[^a-z]/.test(w))))].slice(0, 20);
  const fallback = explicit ? "[No distinctive keyword matches. Try different keywords or omit query for a broad read.]" : text;
  if (!terms.length) return fallback;

  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 500, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const line = start + window.lastIndexOf("\n");
      const space = start + window.lastIndexOf(" ");
      if (line > start + 250) end = line + 1;
      else if (space > start + 250) end = space + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  const hits = chunks.map(chunk => {
    const tokens = new Set(words(chunk));
    return terms.filter(t => tokens.has(t));
  });
  const weights = new Map(terms.map(t => [t, Math.log((chunks.length + 1) / (1 + hits.filter(h => h.includes(t)).length))]));
  const asksCount = /\bhow many\b/i.test(query);
  const ranked = hits.map((h, i) => {
    const score = h.reduce((sum, t) => sum + weights.get(t)!, 0);
    // For limits and quantities, favor matching passages that give a number.
    return { i, score: score > 0 && asksCount && /\b\d+\b/.test(chunks[i]!) ? score * 1.5 + 2 : score };
  })
    .filter(row => row.score > 0).sort((a, b) => b.score - a.score);
  // No distinctive match: keep the normal page budget for paraphrased questions.
  if (!ranked.length) return fallback;

  const label = "[Selected page excerpts. Other text omitted.]\n";
  let left = limit - label.length;
  const kept = new Set<number>();
  const seen = new Set<string>();
  function add(i: number) {
    const chunk = chunks[i];
    if (!chunk || chunk.length + 3 > left || seen.has(chunk.trim())) return;
    kept.add(i);
    seen.add(chunk.trim());
    left -= chunk.length + 3;
  }
  for (const { i } of ranked.slice(0, 4)) add(i);
  add(0);
  for (const { i } of ranked) {
    add(i);
    add(i + 1);
    add(i - 1);
    if (left < 250) break;
  }
  return label + [...kept].sort((a, b) => a - b).map(i => (i && !kept.has(i - 1) ? "\n…\n" : "") + chunks[i]).join("");
}
