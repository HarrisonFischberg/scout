// A finite, explicitly reviewed set of ordinary links. Only the device knows
// the full URLs. A page cannot change the approved destinations on a reload.
import { navigableUrl } from "../actions/vocabulary";
import { cleanUrl, redactSecrets } from "../context/clean";
import type { ToolSpec } from "../providers/types";
import { classifyActivation } from "../safety/classifier";
import type { Snapshot } from "../snapshot/snapshot";

export const VISIT_LINKS: ToolSpec = {
  name: "visit_links",
  description: "When the entire request is to open links and go back repeatedly, use this instead of individual clicks. " +
    "Pass the ordered list of ordinary link refs from this page, one per requested visit. Repeat a ref only to revisit the same link. " +
    "Scout asks once for this exact list, opens each address in the current tab, returns to the starting URL after each, verifies and reports the count, then ends the task. " +
    "Do not use for reading, comparing, interacting with destinations or when further steps are needed.",
  parameters: {
    type: "object",
    properties: { refs: { type: "array", minItems: 2, items: { type: "string" } } },
    required: ["refs"],
  },
};

function ordinary(url: string): boolean {
  return !!navigableUrl(url) && cleanUrl(url) === url && redactSecrets(url) === url;
}

export function planVisits(snap: Snapshot, input: unknown) {
  const refs = (input as { refs?: unknown } | null)?.refs;
  if (!Array.isArray(refs) || refs.length < 2 || !ordinary(snap.url)) return null;
  const urls: string[] = [];
  for (const ref of refs) {
    const el = snap.elements.find(e => e.ref === ref);
    if (!el || el.tag !== "a" || el.role !== "link" || el.disabled || !el.href || !ordinary(el.href)) return null;
    if (classifyActivation(el).sensitive || el.href.split("#")[0] === snap.url.split("#")[0]) return null;
    urls.push(el.href);
  }
  const preview = urls.map((u, i) => {
    const { origin, pathname } = new URL(u);
    return (i + 1) + ". " + origin + (pathname.length > 85 ? pathname.slice(0, 84) + "…" : pathname);
  }).join("\n");
  return { home: snap.url, urls, preview, done: 0, returning: false };
}
