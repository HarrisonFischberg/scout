/**
 * Conversations held in Private Browsing tabs, by tab (owner request
 * 2026-10-17: Scout works in Private Browsing). They are kept while the tab is
 * open, so the panel can reopen them, and deleted from history when the tab
 * closes or Safari restarts.
 */
export const PRIVATE_CONVS_KEY = "privateConversations";

// An unreadable list cannot be treated as empty. That would make every
// private title public, and the next write would lose its owner permanently.
export function parsePrivateConvs(raw: unknown): Record<string, string[]> {
  if (raw === undefined) return {};
  const invalid = () => new Error("Cannot determine private chat ownership");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const out: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if ((k !== "none" && !/^-?\d+$/.test(k)) || !Array.isArray(v)) throw invalid();
    for (const id of v) {
      if (typeof id !== "string" || !id || seen.has(id)) throw invalid();
      seen.add(id);
    }
    out[k] = [...v];
  }
  return out;
}

/** An unidentified private tab has no close event we can tie back to it. */
export function privateOwner(raw: unknown, tab: string): Set<string> {
  return new Set(tab === "none" ? [] : parsePrivateConvs(raw)[tab]);
}
