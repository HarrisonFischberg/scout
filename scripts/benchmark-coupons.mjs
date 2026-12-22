// From repo root: node scripts/benchmark-coupons.mjs > /tmp/scout-coupons.json
// Public pages only. No cart, cookies, provider requests or code redemption.
import { build } from "esbuild";
const bundle = await build({
  stdin: { contents: `
    export { quietPages } from "./src/coupons/quiet-read";
    export { readOwnSite } from "./src/coupons/own-site";
    export { browserRead } from "./src/coupons/browser-read";
    export { browserEvidence, likelyCodePages, majorSitePages } from "./src/coupons/codes";
  `, resolveDir: process.cwd() },
  platform: "node", bundle: true, format: "esm", write: false,
});
const { quietPages, readOwnSite, browserRead, browserEvidence, likelyCodePages, majorSitePages } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const results = [];
// Independent reference list from rendered offers on Dec 18, 2026. Refresh
// when repeating on a later date. These are advertised, not redeemed.
const offers = [
  ["https://photo.walgreens.com/store/deals", "SNOW12 CIDER40 ASAP50 TWO27 BOOKDEC TODAY50 LIGHTS12"],
  ["https://www.snapfish.com/deals", "BOOK60DEC CAL999DEC CRD70DEC ORN70DEC 60STE29DEC ARC1699DEC CAL60DEC MUG299DEC MUG599DEC PLU2199DEC BOOKSDEAL 12BOOKSDEAL MPT299DEC"],
  ["https://www.vistaprint.com/offers", "NEW20 GET50"],
  ["https://www.shutterfly.com/deals/special-offers/", "APP10 EXTRA20 NEWBOOK NEWCAL NEWORNAMENT SENDJOY UPGRADE"],
  ["https://www.shutterfly.com/deals/sem_promotions_details/", "UPGRADE WED50 BLANKET50 MAGNETS40 METALPRINTS40 PUZZLES2499 DRINKWARE40 SHIPGIFTS PB40 CANVASPRINT50 WALLART40 TILES50 PRINTSDEAL35 CARDS999 CALENDAR30 ORNAMENTS40 HOLIDAYCARDS50"],
];
const searches = ["nike.com", "iherb.com", "gymshark.com"].map(domain => [domain]);
const direct = offers.map(([url, codes]) => [new URL(url).hostname.split(".").slice(-2).join("."), url, codes.split(" ")]);
// Run with --background to compare the quiet merchant scan against the
// advertised codes, without calling a provider or constructing a prompt.
const background = process.argv.includes("--background");
const scanned = new Map();
for (const [domain, offer, reference] of (background || process.argv.includes("--direct") ? direct : searches)) {
  if (background) {
    if (!scanned.has(domain)) {
      let requests = 0;
      const reader = quietPages({ hasAccess: async () => true, fetch: (url, init) => {
        requests++;
        if (init.credentials !== "omit") throw new Error("Expected a cookie-free read");
        return fetch(url, init);
      } });
      const { codes, pages } = await readOwnSite(reader, domain);
      scanned.set(domain, { requests, pages, codes: codes.map(c => c.code) });
    }
    const { requests, pages, codes } = scanned.get(domain);
    results.push({ offer, requests, pages, checks: reference.length, missing: reference.filter(c => !codes.includes(c)), codes });
    continue;
  }
  const brand = domain.split(".")[0];
  const merchant = { domain, brand };
  const major = majorSitePages(merchant);
  const urls = offer ? [offer] : [...new Set([...major, ...likelyCodePages(merchant)])];
  const pages = [];
  for (let i = 0; i < urls.length; i += 4) {
    pages.push(...await Promise.all(urls.slice(i, i + 4).map(async url => {
      let status;
      const reader = quietPages({ hasAccess: async () => true, fetch: async (...args) => {
        const response = await fetch(...args);
        status = response.status;
        return response;
      } });
      const result = await browserRead([{ url, reason: "listed" }], reader, { storeWords: new Set([brand.toUpperCase()]) });
      const { codes, outcome } = result.pages[0];
      const text = result.texts.get(url) ?? "";
      console.error(brand, new URL(url).hostname, status, outcome, text.length, codes.length);
      return { url, status, outcome, codes, text, included: !!text && (!major.includes(url) || codes.length > 0) };
    })));
  }
  const included = pages.filter(p => p.included);
  const before = included.map(p => "<<<PAGE " + p.url + ">>>\n" + p.text.slice(0, 12000) + "\n<<<END PAGE>>>").join("\n");
  results.push({ domain, reference, pages, before, after: browserEvidence(included) });
}
console.log(JSON.stringify(results));
