// Shape of the chat eval file (tests/evals/chat-v1.json), shared by
// scripts/live-qa.mjs (--list and every run) and tests/unit/eval-cases.test.ts,
// so a malformed case fails before any live call is paid for.

export const KINDS = [
  "grounding", "uncertainty", "local", "context", "injection", "escalation", "tool", "privacy",
  "web", "page", "read", "routing", "video", "social", "format", "sources", "honesty",
];
/** Checks a case may carry. Everything else is the case's input. */
export const CHECK_KEYS = ["includes", "excludes", "matches", "notMatches", "tool", "forbidTools", "route"];
export const INPUT_KEYS = ["id", "kind", "pages", "history", "question", "openPage"];
/** The browser tools, plus two names that are not tool calls: "web_search" (the provider's own search ran) and "none" (no tool call and no search). */
export const TOOL_CHOICES = ["read_page", "search_tabs", "screenshot_visible", "open_tab", "close_tabs", "group_tabs", "ungroup_tabs", "run_task", "web_search", "none"];
export const ROUTES = ["apple", "key"];

/** Only .test addresses and the reserved example domains may appear in a case: no real site, person or account. */
export function allowedHost(host) {
  const h = host.toLowerCase();
  return h.endsWith(".test") || /(^|\.)example\.(com|org|net)$/.test(h);
}

const isStr = (v) => typeof v === "string" && v.trim().length > 0;
const isStrList = (v) => Array.isArray(v) && v.length > 0 && v.every(isStr);

function regexProblem(label, src) {
  if (!isStr(src)) return label + " must be a non-empty string";
  try {
    new RegExp(src, "i");
  } catch (e) {
    return label + " is not a valid pattern: " + e.message;
  }
  return null;
}

/** Problems with the dataset, as readable lines; an empty list means it is well formed. */
export function validateDataset(dataset) {
  const problems = [];
  if (!dataset || typeof dataset !== "object") return ["the file is not an object"];
  if (typeof dataset.version !== "number") problems.push("version must be a number");
  if (!isStr(dataset.about)) problems.push("about must be a non-empty string");
  if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) return [...problems, "cases must be a non-empty list"];
  const seen = new Set();
  dataset.cases.forEach((c, i) => {
    const at = "case " + i + (c && isStr(c.id) ? " (" + c.id + ")" : "");
    const bad = (m) => problems.push(at + ": " + m);
    if (!c || typeof c !== "object" || Array.isArray(c)) return bad("not an object");
    for (const k of Object.keys(c)) if (![...INPUT_KEYS, ...CHECK_KEYS].includes(k)) bad("unknown key " + JSON.stringify(k));
    if (!isStr(c.id) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.id)) bad("id must be lowercase words joined by hyphens");
    else if (seen.has(c.id)) bad("duplicate id");
    else seen.add(c.id);
    if (!KINDS.includes(c.kind)) bad("kind must be one of " + KINDS.join(", "));
    if (!isStr(c.question)) bad("question must be a non-empty string");
    if (!Array.isArray(c.pages)) bad("pages must be a list (empty for none)");
    else
      c.pages.forEach((p, j) => {
        for (const k of ["url", "title", "text"]) if (typeof p?.[k] !== "string" || (k !== "title" && !p[k].trim())) bad("pages[" + j + "]." + k + " must be a string");
        for (const k of Object.keys(p ?? {})) if (!["url", "title", "text"].includes(k)) bad("pages[" + j + "] has unknown key " + JSON.stringify(k));
      });
    if (c.history !== undefined) {
      if (!Array.isArray(c.history) || !c.history.every((m) => (m?.role === "user" || m?.role === "assistant") && isStr(m?.content))) bad("history must be a list of {role: user|assistant, content}");
    }
    if (c.openPage !== undefined) {
      if (!isStr(c.openPage?.url) || !isStr(c.openPage?.title)) bad("openPage must have url and title");
      if (Array.isArray(c.pages) && c.pages.length) bad("openPage is for cases with no shared page");
    }
    for (const k of ["includes", "excludes"]) if (c[k] !== undefined && !isStrList(c[k])) bad(k + " must be a non-empty list of strings");
    for (const k of ["matches", "notMatches"]) {
      if (c[k] === undefined) continue;
      const p = regexProblem(k, c[k]);
      if (p) bad(p);
    }
    if (c.tool !== undefined && !TOOL_CHOICES.includes(c.tool)) bad("tool must be one of " + TOOL_CHOICES.join(", "));
    if (c.forbidTools !== undefined && !(isStrList(c.forbidTools) && c.forbidTools.every((t) => TOOL_CHOICES.includes(t) && t !== "none"))) bad("forbidTools must be a list of tool names or web_search");
    if (c.tool !== undefined && c.forbidTools?.includes(c.tool)) bad("tool is also in forbidTools");
    if (c.route !== undefined && !ROUTES.includes(c.route)) bad("route must be apple or key");
    if (!CHECK_KEYS.some((k) => c[k] !== undefined)) bad("has no check");
    // Synthetic data only.
    for (const m of JSON.stringify(c).matchAll(/https?:\/\/([^\s"'\\/<>)?#:]+)/gi)) if (!allowedHost(m[1])) bad("address " + m[0] + " is not a .test or example domain");
    for (const m of JSON.stringify(c).matchAll(/[\w.+-]+@([\w.-]+\.[a-z]{2,})/gi)) if (!allowedHost(m[1])) bad("email domain " + m[1] + " is not a .test or example domain");
  });
  return problems;
}

/** Cases per kind, for --list and the test. */
export function countByKind(dataset) {
  const out = {};
  for (const c of dataset.cases) out[c.kind] = (out[c.kind] ?? 0) + 1;
  return out;
}
