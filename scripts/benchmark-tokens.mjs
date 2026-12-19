// Node 22+. Install js-tiktoken in a temporary directory and pass its path:
// npm install --prefix /tmp/scout-metrics js-tiktoken@1.0.21
// node scripts/benchmark-tokens.mjs /tmp/scout-metrics /tmp/{pages,coupons,direct}.json
// Counts prompt text, not provider-side overhead, hidden search results or outputs.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
const [deps, ...files] = process.argv.slice(2);
const tokenizer = createRequire(resolve(deps, "package.json"))("js-tiktoken").getEncoding("o200k_base");
const count = s => tokenizer.encode(s, [], []).length;
const bundle = await build({ entryPoints: ["src/coupons/codes.ts"], bundle: true, write: false, format: "esm" });
const { browserEvidence } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
// Offer details observed separately from the code itself. Require nearby evidence.
const conditions = [
  ["SNOW12", "4x6 Prints 100+"], ["TWO27", "Buy 1 Get 1 FREE Wall Calendars"],
  ["CRD70DEC", "70% off"], ["BOOK60DEC", "Ends: 12/20"],
  ["NEW20", "20% off your first purchase"], ["GET50", "June 30, 2027"],
  ["NEWBOOK", "New Customer Exclusive"], ["SENDJOY", "Just pay shipping"],
  ["WED50", "Free Economy Shipping"], ["PB40", "December 31, 2026"],
];
for (const file of files) {
  const rows = JSON.parse(readFileSync(file, "utf8"));
  let oldTotal = 0, newTotal = 0;
  for (const r of rows) {
    const included = r.pages?.filter(p => p.included);
    const after = included ? browserEvidence(included) : r.after;
    const beforeTokens = count(r.before), afterTokens = count(after);
    oldTotal += beforeTokens;
    newTotal += afterTokens;
    const facts = r.facts ?? r.reference ?? [...new Set(included.flatMap(p => p.codes))];
    const missing = t => {
      const tokens = new Set(t.toUpperCase().match(/[A-Z0-9_-]+/g));
      return facts.filter(f => !tokens.has(f));
    };
    for (const [code, detail] of conditions) {
      if (!r.reference?.includes(code)) continue;
      const retained = t => [...t.matchAll(new RegExp("\\b" + code + "\\b", "gi"))].some(m =>
        t.slice(Math.max(0, m.index - 180), m.index + 180).replace(/\s+/g, " ").includes(detail));
      console.log("Offer detail", code, detail, { source: retained(included[0].text), before: retained(r.before), after: retained(after) });
    }
    console.log(r.url ?? r.pages[0].url, { beforeTokens, afterTokens, checks: facts.length,
      sourceMissing: r.sourceMissing ?? missing(included.map(p => p.text).join("\n")),
      beforeMissing: r.beforeMissing ?? missing(r.before), afterMissing: r.afterMissing ?? missing(after) });
  }
  console.log(file, { oldTotal, newTotal, saved: oldTotal - newTotal, percent: (100 * (1 - newTotal / oldTotal)).toFixed(1) });
}
