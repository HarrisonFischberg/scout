import { expect, test, type Page } from "@playwright/test";
import { GOOD_KEY, openPopup } from "./popup";

// Mic button (owner, 2026-10-17): speech to text into the box; Send sends as
// usual. The browser's recognizer is replaced by a stub the test drives
// through window hooks, so the same steps run in any engine. Synthetic data only.

/** Stub recognizer: __hear(text, final) feeds text, __endListening(error?) ends it. */
async function stubSpeech(page: Page, opts: { refuse?: boolean; none?: boolean; silent?: boolean } = {}): Promise<void> {
  await page.addInitScript(({ refuse, none, silent }) => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__listening = false;
    let current: Record<string, unknown> | null = null;
    class Rec {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onstart: (() => void) | null = null;
      start(): void {
        current = this as unknown as Record<string, unknown>;
        g.__starts = ((g.__starts as number) ?? 0) + 1;
        if (silent) {
          g.__listening = true;
          return;
        }
        setTimeout(() => this.onstart?.(), 0);
        g.__listening = true;
        g.__continuous = this.continuous;
        // `refuse` refuses only the panel's own recognizer; the page's (g.__inPage) works.
        if (refuse && !g.__inPage) setTimeout(() => (g.__endListening as (e?: string) => void)("not-allowed"), 10);
        else if (g.__pageRefuses && g.__inPage) setTimeout(() => (g.__endListening as (e?: string) => void)("not-allowed"), 10);
      }
      stop(): void {
        if (!silent) (g.__endListening as () => void)();
      }
      abort(): void {
        (g.__endListening as (e?: string) => void)("aborted");
      }
    }
    g.__hear = (text: string, final: boolean) => {
      const r = current as unknown as Rec | null;
      r?.onresult?.({ results: [{ isFinal: final, 0: { transcript: text } }] });
    };
    g.__endListening = (error?: string) => {
      const r = current as unknown as Rec | null;
      if (!r) return;
      current = null;
      g.__listening = false;
      if (error) r.onerror?.({ error });
      r.onend?.();
    };
    if (none) {
      delete g.webkitSpeechRecognition;
      delete g.SpeechRecognition;
    } else {
      g.webkitSpeechRecognition = Rec;
      g.SpeechRecognition = undefined;
    }
  }, { refuse: opts.refuse === true, none: opts.none === true, silent: opts.silent === true });
}

const foot = (page: Page) => page.locator(".composer-foot");

test("the mic and Send are both always in the row", async ({ page }) => {
  await stubSpeech(page);
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toBeVisible();
  await expect(foot(page).getByRole("button", { name: "Send" })).toBeVisible();
  await page.getByLabel("Ask about this page").fill("hello");
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toBeVisible();
  await expect(foot(page).getByRole("button", { name: "Send" })).toBeVisible();
  expect(await foot(page).evaluate((n) => n.scrollWidth - n.clientWidth)).toBe(0);
});

test("the mic types what was said after what was typed, sends nothing, and Send sends it as usual", async ({ page }) => {
  await stubSpeech(page);
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const box = page.getByLabel("Ask about this page");
  await box.fill("What does");
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(foot(page).getByRole("button", { name: "Stop dictating" })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => (window as unknown as { __continuous: boolean }).__continuous)).toBe(true);
  await page.evaluate(() => (window as unknown as { __hear: (t: string, f: boolean) => void }).__hear("the widget cost", false));
  await expect(box).toHaveValue("What does the widget cost");
  await foot(page).getByRole("button", { name: "Stop dictating" }).click();
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
  await expect(box).toHaveValue("What does the widget cost");
  await expect(page.locator(".msg.user")).toHaveCount(0);
  await foot(page).getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".msg.user").last()).toHaveText("What does the widget cost");
  await expect(page.locator(".msg.assistant").last()).toContainText("The widget costs $10.");
});

test("without a recognizer the mic explains keyboard dictation", async ({ page }) => {
  await stubSpeech(page, { none: true });
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator("#status")).toContainText("to dictate instead");
});

test("a mic that never starts (iPhone Safari) turns itself off with a message", async ({ page }) => {
  test.setTimeout(45000);
  await stubSpeech(page, { silent: true });
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(foot(page).getByRole("button", { name: "Stop dictating" })).toHaveAttribute("aria-pressed", "true");
  // 4 s for the panel, then up to 15 s for the page's microphone question.
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false", { timeout: 25000 });
  await expect(page.locator("#status")).toContainText("didn't let Scout use the microphone");
  await expect(page.locator("#status")).toContainText("to dictate instead");
});

test("tapping a stuck mic again turns it off", async ({ page }) => {
  await stubSpeech(page, { silent: true });
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await foot(page).getByRole("button", { name: "Stop dictating" }).click();
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false", { timeout: 2000 });
});

test("when Safari refuses the panel's mic, Scout listens from the page and the mic stays on", async ({ page }) => {
  await stubSpeech(page, { refuse: true });
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  const box = page.getByLabel("Ask about this page");
  await box.fill("Find");
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator("#status")).toHaveText("Listening…");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pageCalls?: number }).__pageCalls ?? 0)).toBeGreaterThan(1);
  await expect(foot(page).getByRole("button", { name: "Stop dictating" })).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => (window as unknown as { __hear: (t: string, f: boolean) => void }).__hear("cheap shoes", true));
  await expect(box).toHaveValue("Find cheap shoes");
  await foot(page).getByRole("button", { name: "Stop dictating" }).click();
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
  await expect(box).toHaveValue("Find cheap shoes");
  await expect(page.locator("#status")).toHaveText("");
});

test("after one refusal the mic still lights up and goes straight to the page", async ({ page }) => {
  await stubSpeech(page, { refuse: true });
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pageCalls?: number }).__pageCalls ?? 0)).toBeGreaterThan(0);
  await foot(page).getByRole("button", { name: "Stop dictating" }).click();
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(foot(page).getByRole("button", { name: "Stop dictating" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#status")).toHaveText("Listening…");
  await page.evaluate(() => (window as unknown as { __hear: (t: string, f: boolean) => void }).__hear("hello", true));
  await expect(page.getByLabel("Ask about this page")).toHaveValue("hello");
});

test("when the page refuses too, the mic turns off and says why", async ({ page }) => {
  await stubSpeech(page, { refuse: true });
  await page.addInitScript(() => ((globalThis as unknown as Record<string, unknown>).__pageRefuses = true));
  await openPopup(page, { keys: { anthropic: GOOD_KEY } });
  await foot(page).getByRole("button", { name: "Dictate" }).click();
  await expect(page.locator("#status")).toContainText("Safari didn't allow the microphone here.");
  await expect(foot(page).getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
});

test.describe("on iPhone (owner choice 2026-10-20)", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 700 } });
  test("Scout's mic is hidden and Send still fits", async ({ page }) => {
    await stubSpeech(page);
    await openPopup(page, { keys: { anthropic: GOOD_KEY } });
    await expect(foot(page).getByRole("button", { name: "Send" })).toBeVisible();
    await expect(page.locator("#mic")).toBeHidden();
    expect(await foot(page).evaluate((n) => n.scrollWidth - n.clientWidth)).toBe(0);
  });
});
