import { expect, test } from "@playwright/test";
import { highlightPhrase } from "../../src/chat/evidence";

for (const mobile of [false, true]) {
  test.describe(mobile ? "iPhone touch" : "Mac", () => {
    test.use({ isMobile: mobile, hasTouch: mobile, viewport: mobile ? { width: 390, height: 844 } : { width: 1100, height: 800 } });
    test("live citation highlight respects markup, URL and ambiguity", async ({ page }) => {
      await page.setContent('<meta name="viewport" content="width=device-width"><div style="height:200vh"></div><p>Returns are <b>accepted</b> within 30 days.</p>');
      const phrase = "Returns are accepted within 30 days";
      const show = (url: string) => page.evaluate(`(${highlightPhrase.toString()})(${JSON.stringify(url)}, ${JSON.stringify(phrase)})`);
      expect(await show("https://other.test/")).toBe(false);
      expect(await show(page.url())).toBe(true);
      await expect(page.locator("p")).toBeInViewport();
      expect(await page.evaluate(() => String([...CSS.highlights.get("scout-passage")!][0]))).toBe(phrase);
      await page.evaluate(() => document.body.append(document.querySelector("p")!.cloneNode(true)));
      expect(await show(page.url())).toBe(false);
    });
  });
}
