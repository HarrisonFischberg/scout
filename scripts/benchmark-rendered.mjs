// Check the separate local path used when the user has the offer page open.
// node scripts/benchmark-rendered.mjs /tmp/direct.json
import { chromium } from "playwright";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
const bundle = await build({
  stdin: { contents: `
    import { domCodeTree, pageCodes } from "./src/coupons/page-codes";
    window.extractScoutCodes = () => pageCodes(domCodeTree(document.body)).map(c => c.code);
  `, resolveDir: process.cwd() },
  format: "iife", bundle: true, write: false,
});
const browser = await chromium.launch();
try {
  await Promise.all(rows.map(async row => {
    const url = row.pages[0].url;
    const page = await browser.newPage();
    try {
      const response = await page.goto(url, { waitUntil: "domcontentloaded" });
      if (!response?.ok()) throw new Error(String(response?.status()));
      await page.waitForFunction(codes => codes.every(c => document.body.innerText.includes(c)), row.reference, { timeout: 10000 }).catch(() => {});
      await page.evaluate(bundle.outputFiles[0].text);
      const codes = await page.evaluate(() => window.extractScoutCodes());
      const visible = new Set((await page.locator("body").innerText()).toUpperCase().match(/[A-Z0-9_-]+/g));
      console.log(url, { checks: row.reference.length, visibleMissing: row.reference.filter(c => !visible.has(c)),
        localMissing: row.reference.filter(c => !codes.includes(c)), codes });
    } catch (e) {
      console.error(url, e.message);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }));
} finally {
  await browser.close();
}
