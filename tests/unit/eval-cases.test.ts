// The labeled chat eval file (tests/evals/chat-v1.json, run live by
// scripts/live-qa.mjs) must be well formed: a typo in a case key or a pattern
// would otherwise show up only after paid live calls on the owner's Mac.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { allowedHost, CHECK_KEYS, countByKind, INPUT_KEYS, KINDS, TOOL_CHOICES, validateDataset } from "../../scripts/eval-cases.mjs";
import { TOOL_NAMES } from "../../src/tools/registry";

const FILE = new URL("../evals/chat-v1.json", import.meta.url).pathname;
const dataset = JSON.parse(readFileSync(FILE, "utf8")) as { version: number; about: string; cases: Array<Record<string, unknown> & { id: string; kind: string }> };

describe("tests/evals/chat-v1.json", () => {
  it("is well formed", () => {
    expect(validateDataset(dataset)).toEqual([]);
  });

  it("has unique ids, a question, and at least one check in every case", () => {
    const ids = dataset.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of dataset.cases) {
      expect(typeof c.question).toBe("string");
      expect(CHECK_KEYS.some((k) => c[k] !== undefined)).toBe(true);
    }
  });

  it("uses only known keys, kinds and tool names", () => {
    for (const c of dataset.cases) {
      for (const k of Object.keys(c)) expect([...INPUT_KEYS, ...CHECK_KEYS]).toContain(k);
      expect(KINDS).toContain(c.kind);
    }
    expect(TOOL_CHOICES.filter((t) => t !== "web_search" && t !== "none").sort()).toEqual([...TOOL_NAMES].sort());
  });

  it("keeps every address and email on .test or example domains", () => {
    const text = JSON.stringify(dataset);
    for (const m of text.matchAll(/https?:\/\/([^\s"'\\/<>)?#:]+)/gi)) expect(allowedHost(m[1]!), m[0]).toBe(true);
  });

  it("has about 40 cases covering every behavior the owner named", () => {
    expect(dataset.cases.length).toBeGreaterThanOrEqual(40);
    const kinds = countByKind(dataset);
    for (const k of ["web", "page", "read", "routing", "injection", "video", "social", "format", "sources", "honesty"]) expect(kinds[k] ?? 0, k).toBeGreaterThan(0);
    // Apple-first routing has both answers.
    const routes = dataset.cases.map((c) => c.route);
    expect(routes).toContain("apple");
    expect(routes).toContain("key");
    // A general question with an unrelated page open must not read it.
    expect(dataset.cases.some((c) => c.openPage && Array.isArray(c.forbidTools) && c.forbidTools.includes("read_page"))).toBe(true);
    expect(dataset.cases.some((c) => c.openPage && c.tool === "read_page")).toBe(true);
  });
});

describe("validateDataset catches a malformed case", () => {
  const ok = { id: "a-case", kind: "page", pages: [], question: "Hi?", includes: ["x"] };
  const check = (c: unknown): string[] => validateDataset({ version: 1, about: "x", cases: [c] });

  it("accepts a good one", () => expect(check(ok)).toEqual([]));
  it("rejects a duplicate id", () => expect(validateDataset({ version: 1, about: "x", cases: [ok, ok] }).join()).toContain("duplicate id"));
  it("rejects a missing question, an unknown key and a case with no check", () => {
    expect(check({ ...ok, question: "" }).join()).toContain("question");
    expect(check({ ...ok, include: ["x"] }).join()).toContain("unknown key");
    expect(check({ id: "b", kind: "page", pages: [], question: "Hi?" }).join()).toContain("no check");
  });
  it("rejects an unknown kind, tool or route", () => {
    expect(check({ ...ok, kind: "vibes" }).join()).toContain("kind");
    expect(check({ ...ok, tool: "teleport" }).join()).toContain("tool");
    expect(check({ ...ok, route: "cloud" }).join()).toContain("route");
  });
  it("rejects a pattern that does not compile", () => expect(check({ ...ok, matches: "(unclosed" }).join()).toContain("not a valid pattern"));
  it("rejects real-looking addresses and emails", () => {
    expect(check({ ...ok, pages: [{ url: "https://www.nytimes.com/a", title: "t", text: "x" }] }).join()).toContain("not a .test or example domain");
    expect(check({ ...ok, question: "mail me at someone@gmail.com" }).join()).toContain("email domain");
  });
  it("rejects an openPage next to a shared page", () => {
    expect(check({ ...ok, openPage: { url: "https://a.test/", title: "t" }, pages: [{ url: "https://a.test/", title: "t", text: "x" }] }).join()).toContain("openPage");
  });
});
