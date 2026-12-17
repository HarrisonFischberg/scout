// Render real WebKit release captures into the 4 App Store display sizes.
// Run from repo root after npm run build:release and
// npx playwright test -c impeccable-review/tools/appstore.config.ts.
import { chromium } from "@playwright/test";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { imageInfo } from "../../../scripts/check-store-screenshots.mjs";

import { sizes, forDisplay, fileName } from "./gallery.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const panels = resolve(process.env.OUT ?? here("../../../build/appstore-panels"));
const target = resolve(process.env.GALLERY ?? here("../screenshots"));
const browser = await chromium.launch();
try {
  for (const z of sizes) {
    if (process.env.SIZE && !z.suffix.includes(process.env.SIZE) && z.dev !== process.env.SIZE) continue;
    const [width, height] = z.px;
    const page = await browser.newPage({
      viewport: { width: width / z.scale, height: height / z.scale },
      deviceScaleFactor: z.scale,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const s of forDisplay(z)) {
      if (process.env.ONLY && !s.name.match(process.env.ONLY)) continue;
      const panel = resolve(panels, z.dev + "-" + s.name.replace(/^\d+-/, "") + ".png");
      if (!existsSync(panel)) throw Error("Missing WebKit capture " + panel);
      const url = pathToFileURL(here("scene.html"));
      url.searchParams.set("config", JSON.stringify({ zoom: 1, ...z, ...s, img: pathToFileURL(panel).href }));
      await page.goto(url.href);
      await page.evaluate(async () => {
        await Promise.all([document.fonts.ready, ...Array.from(document.images, (img) => img.decode())]);
        const title = document.querySelector("header").getBoundingClientRect();
        const ui = document.querySelector("figure").getBoundingClientRect();
        const lines = [...document.querySelectorAll("h1 span")];
        if (
          !document.fonts.check("600 45px Fraunces") ||
          lines.some((e) => e.scrollWidth > e.clientWidth + 1) ||
          ui.right > innerWidth ||
          ui.bottom > innerHeight ||
          (ui.left < title.right && ui.top <= title.bottom + 10)
        )
          throw Error("Check type, clipping or overlap in " + location.search);
      });
      if (errors.length) throw Error(errors.join("\n"));
      const path = resolve(target, z.dev === "mac" ? "mac" : "ios", "en-US", fileName(z, s));
      mkdirSync(dirname(path), { recursive: true });
      const buf = await page.screenshot({ path });
      const info = imageInfo(buf);
      if (!info || info.alpha || info.width !== width || info.height !== height)
        throw Error("Invalid image " + path);
      console.log(path);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
