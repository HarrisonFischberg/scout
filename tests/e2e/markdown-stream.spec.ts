import { expect, test } from "@playwright/test";
import { build } from "esbuild";

test("streamed Markdown matches a fresh render at every cut and keeps completed controls alive", async ({ page }) => {
  const bundle = await build({
    entryPoints: ["src/chat/markdown.ts"], write: false, bundle: true, format: "iife", globalName: "format",
  });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  const result = await page.evaluate(() => {
    const { markdownStream, renderMarkdown } = (window as unknown as { format: typeof import("../../src/chat/markdown") }).format;
    const target = document.createElement("div");
    const control = document.createElement("div");
    document.body.append(target);
    const render = markdownStream(document, target);
    const docs = [
      "An **intro** [1].\r\n\r\n### Heading\r\n\r\nA *new* paragraph.\n\nMore.",
      "1. **First**\n\n   An explanation\n\n\n2. Second\n\nAfter the list",
      "- first\n\n\n- second\n  - nested\n\n> A quote\n> More\n\nNext",
      "A | B\n--|--\n1 | 2\n\nMore\n\n---\n\nAnother",
      "Start\n\n```js\nfunction hi() {}\n\nconst x = 3;\n```\n\nAfter code",
      "$$x\n\n+ 2\n\n= 4$$\n\nText with $y$\n\n\\[\na\n\nb\n\\]",
      "A [link](https://example.test/)\n\n<img src=x>\n\nEnd",
    ];
    const options = { sources: [{ title: "Reference", url: "https://example.test" }] };
    for (const doc of docs) {
      for (let i = 0; i <= doc.length; i++) {
        const text = doc.slice(0, i);
        render(text, options);
        renderMarkdown(document, control, text, options);
        if (target.innerHTML !== control.innerHTML) return { mismatch: text, actual: target.innerHTML, expected: control.innerHTML };
      }
    }
    const first = "```js\nconst x = 1;\n```\n\nSource [1].\n\n";
    render(first, options);
    const button = target.querySelector("button")!;
    button.focus();
    render(first + "More text", options);
    const retained = button === document.activeElement && button === target.querySelector("button");
    render(first + "More text", { sources: [{ url: "https://updated.test/" }] });
    return { retained, href: target.querySelector("a")?.href };
  });
  expect(result).toEqual({ retained: true, href: "https://updated.test/" });
});
