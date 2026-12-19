import { test, expect } from "@playwright/test";
import { extractPage } from "../../src/context/extract";

test("extraction stops inspecting rows after 50 visible rows", async ({ page }) => {
  await page.setContent("<table><tr hidden><td>hidden</td></tr>" +
    Array.from({ length: 1000 }, (_, i) => `<tr><td>row ${i}</td></tr>`).join("") + "</table>");
  await page.evaluate(() => {
    const check = Element.prototype.checkVisibility;
    HTMLTableRowElement.prototype.checkVisibility = function (options) {
      this.setAttribute("data-inspected", "");
      return check.call(this, options);
    };
  });
  const { text } = await page.evaluate(extractPage);
  expect(text).toContain("| row 0 |\n| --- |");
  expect(text).toContain("| row 49 |");
  expect(text).not.toContain("| row 50 |");
  expect(text).not.toContain("hidden");
  expect(await page.locator("tr[data-inspected]").count()).toBe(50);
});

test("extraction skips later list items when the text budget runs out", async ({ page }) => {
  await page.setContent(`<ol><li>${"x".repeat(60001)}</li><li>later</li></ol>`);
  await page.evaluate(() => {
    document.querySelector("li:last-child")!.checkVisibility = () => {
      throw new Error("unnecessary visibility check");
    };
  });
  const result = await page.evaluate(extractPage);
  expect(result.truncated).toBe(true);
  expect(result.text).toBe("1. " + "x".repeat(60000));
});
