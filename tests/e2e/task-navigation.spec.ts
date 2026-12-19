import { expect, test, type Page } from "@playwright/test";
import { buildSync } from "esbuild";

const content = buildSync({ entryPoints: ["src/content.ts"], bundle: true, write: false }).outputFiles[0]!.text;
const send = <T>(page: Page, req: unknown): Promise<T> =>
  page.evaluate((r) => (window as unknown as { __safariScoutHandle: (r: unknown) => T }).__safariScoutHandle(r), req);

async function act(page: Page, name: string, action: Record<string, unknown>) {
  const snap = await send<{ elements: { ref: string; name: string }[] }>(page, { type: "scout:snapshot" });
  const item = snap.elements.find((e) => e.name === name);
  if (!item) throw new Error("Missing control " + name);
  return send<{ ok: boolean }>(page, { type: "scout:task-act", action: { ...action, target: { ref: item.ref } } });
}

test("Enter respects validation and client-side search on a help site", async ({ page }) => {
  await page.setContent('<form><input aria-label="Search" required></form>');
  await page.evaluate(() => {
    const form = document.forms[0]!;
    form.submit = () => { throw new Error("bypassed submit event"); };
    form.onsubmit = (event) => {
      event.preventDefault();
      document.title += "result";
    };
  });
  await page.addScriptTag({ content });
  const enter = { type: "key", key: "Enter", modifiers: [] };
  expect((await act(page, "Search", enter)).ok).toBe(true);
  expect(await page.title()).toBe("");
  expect((await act(page, "Search", { type: "type", text: "billing" })).ok).toBe(true);
  expect((await act(page, "Search", enter)).ok).toBe(true);
  expect(await page.title()).toBe("result");
});

test("a pointer-driven menu retains focus and exposes freshly mounted options", async ({ page }) => {
  await page.setContent("<button>Color</button>");
  await page.evaluate(() => {
    document.querySelector("button")!.onpointerdown = (event) => {
      if (!event.isPrimary || event.pointerType !== "mouse") return;
      event.preventDefault();
      const option = document.createElement("div");
      option.setAttribute("role", "option");
      option.tabIndex = -1;
      option.textContent = "Cobalt";
      option.onclick = () => { document.title = "Cobalt"; };
      document.body.append(option);
      option.focus();
    };
  });
  await page.addScriptTag({ content });
  expect((await act(page, "Color", { type: "click" })).ok).toBe(true);
  await expect(page.getByRole("option")).toBeFocused();
  expect((await act(page, "Cobalt", { type: "click" })).ok).toBe(true);
  expect(await page.title()).toBe("Cobalt");
});

test("native color selection skips disabled groups and respects distinct labels sharing a value", async ({ page }) => {
  await page.setContent(`<select aria-label="Color">
    <option value="blue">Navy</option><option value="blue">Cobalt</option>
    <optgroup disabled label="Sold out"><option>Red</option></optgroup></select>`);
  await page.addScriptTag({ content });
  expect((await act(page, "Color", { type: "fill_field", value: "Cobalt" })).ok).toBe(true);
  expect((await act(page, "Color", { type: "fill_field", value: "Red" })).ok).toBe(false);
  const snap = await send<{ elements: unknown[] }>(page, { type: "scout:snapshot", taskScope: true });
  expect(snap.elements[0]).toMatchObject({ value: "Cobalt", choices: ["Navy", "Cobalt"] });
  await expect(page.locator("option:checked")).toHaveText("Cobalt");
});
