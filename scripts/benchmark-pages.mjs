// Run from repo root: node scripts/benchmark-pages.mjs /tmp/scout-pages.json
// Checks literal evidence in the page body, excluding the user message.
// Review missing phrases for site changes before interpreting a score.
import { build } from "esbuild";
import { chromium } from "playwright";
import { writeFile } from "node:fs/promises";

const cases = [
  ["https://www.apple.com/shop/help/returns_refund", "What is Apple's standard return policy and which products are excluded?",
    ["14 calendar days", "purchased directly from Apple", "Electronic Software Downloads", "not been installed on any computer"]],
  ["https://www.apple.com/shop/help/shipping_delivery", "How does shipping to Puerto Rico work?",
    ["2–5 days", "Culebra and Vieques twice per week", "some zip codes for an additional cost"]],
  ["https://www.apple.com/shop/help/payments", "How many Apple gift cards can I use online and in store? Can I combine them with PayPal?",
    ["eight Apple Gift Cards at", "20 Apple Gift Cards for one transaction", "can’t be used with PayPal"]],
  ["https://docs.python.org/3/library/zipfile.html", "When was Path.is_symlink introduced and how did its behavior change?",
    ["references a symbolic link", "Added in version 3.12.", "Changed in version 3.13: Previously, `is_symlink` would unconditionally return `False`"]],
  ["https://docs.python.org/3/library/csv.html", "How does the CSV Sniffer detect a header and is it reliable?",
    ["rows contain numeric values", "Twenty-one rows after the header", "more than half of the columns", "both false positives and negatives"]],
  ["https://www.nps.gov/yell/planyourvisit/fees.htm", "What do the senior annual and lifetime passes cost and who qualifies?",
    ["US citizens and residents 62+ years old | $20.00", "US citizens and residents 62+ years old | $80.00"]],
  ["https://www.usps.com/ship/priority-mail.htm", "How much insurance is included with Priority Mail and what are the exclusions?",
    ["up to $100 of insurance", "applicable USPS Tracking barcode", "Priority Mail Open & Distribute", "Premium Forwarding Service-Commercial", "replaces the included insurance"]],
  ["https://www.amtrak.com/refund-and-cancellation-policy", "How do cancellations for private rooms work at different times before departure?",
    ["121 days or more", "120 to 15 days", "Within 14 days of departure", "75% of total fare is returned as a non-refundable"]],
];

const bundled = await build({
  stdin: { contents: `
    export {extractPage} from "./src/context/extract";
    export {toPageContext} from "./src/context/clean";
    export {buildMessages,fencePage} from "./src/chat/prompt";
  `, resolveDir: process.cwd() },
  bundle: true, format: "esm", write: false,
});
const scout = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
const browser = await chromium.launch();
try {
  const rows = await Promise.all(cases.map(async ([url, question, facts]) => {
    const tab = await browser.newPage();
    try {
      const res = await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      if (!res?.ok()) throw new Error(String(res?.status()));
      const { page, partial } = scout.toPageContext(await tab.evaluate(scout.extractPage));
      const suffix = "\n\nUser message: " + question;
      const before = scout.fencePage(page) + suffix;
      const after = scout.buildMessages([], question, page)[0].content;
      const missing = text => facts.filter(f => !text.replace(/\s+/g, " ").includes(f));
      const sourceMissing = missing(page.text);
      const beforeMissing = missing(before.slice(0, -suffix.length));
      const afterMissing = missing(after.slice(0, -suffix.length));
      console.log(url, before.length, after.length, { sourceMissing, beforeMissing, afterMissing });
      if (sourceMissing.length) process.exitCode = 1;
      return { url, question, before, after, facts, sourceMissing, beforeMissing, afterMissing, partial };
    } catch (error) {
      process.exitCode = 1;
      console.error(url, error.message);
      return null;
    } finally {
      await tab.close();
    }
  }));
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(rows.filter(Boolean), null, 2));
} finally {
  await browser.close();
}
