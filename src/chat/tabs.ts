// Multi-tab context (T012). Which tabs go with a question is the user's
// explicit choice (Part 2 attach picker, src/panel/attach.ts); this holds the
// tab shape, the cap, and how page text is shared out of the prompt budget.

export interface TabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

export const MAX_EXTRA_TABS = 4;

/** Splits one character budget across pages; the first (active) page keeps the larger share. */
export function shareBudget(count: number, total: number): number[] {
  if (count <= 1) return [total];
  const rest = Math.floor(total / (2 * (count - 1)));
  return [total - rest * (count - 1), ...Array.from({ length: count - 1 }, () => rest)];
}

/** Give unused space from short pages to the pages that still need it. */
export function pageBudgets(lengths: number[], total: number): number[] {
  const shares = shareBudget(lengths.length, total);
  const used = lengths.map((n, i) => Math.min(n, shares[i]!));
  let left = total - used.reduce((sum, n) => sum + n, 0);
  const pending = lengths.map((n, i) => ({ i, need: n - used[i]! }))
    .filter((p) => p.need > 0).sort((a, b) => a.need - b.need);
  for (const [index, { i, need }] of pending.entries()) {
    const extra = Math.min(need, Math.floor(left / (pending.length - index)));
    used[i] = used[i]! + extra;
    left -= extra;
  }
  return used;
}
