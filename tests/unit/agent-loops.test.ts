import { describe, expect, it } from "vitest";
import { LoopDetector } from "../../src/agent/loops";
import { parseBatch } from "../../src/actions/vocabulary";
import type { Snapshot } from "../../src/snapshot/snapshot";

const list: Snapshot = {
  url: "https://news.test/",
  title: "News",
  text: "Articles",
  elements: [{ ref: "e1", role: "button", tag: "button", name: "Next" }],
  truncated: false,
};
const click = { type: "click", target: { ref: "e1" } };
const next = parseBatch([click]);

describe("Scout loop detection", () => {
  it("stops repeated unchanged actions even with changing wait times, screenshots and approval flags", () => {
    const detector = new LoopDetector();
    expect(detector.check(list, next)).toBeUndefined();
    expect(detector.check(list, parseBatch([{ ...click, approved: true }, { type: "wait", ms: 1100 }]))).toBeUndefined();
    expect(detector.check(list, parseBatch([{ type: "screenshot" }, click, { type: "wait", ms: 1500 }]))).toContain("3 times");
  });

  it.each([2, 3, 8, 24])("breaks a recurring %i-step path", period => {
    const detector = new LoopDetector();
    for (let i = 0; i < period * 3; i++) {
      const result = detector.check({ ...list, url: list.url + (i % period) }, next);
      if (i < period * 3 - 1) expect(result).toBeUndefined();
      else expect(result).toContain(period + "-step");
    }
  });

  it("allows hundreds of visits through the same landing page and menu to different destinations", () => {
    const detector = new LoopDetector();
    for (let i = 0; i < 200; i++) {
      expect(detector.check(list, next)).toBeUndefined();
      expect(detector.check({ ...list, title: "Menu" }, parseBatch([{ type: "click", target: { ref: "e" + i } }]))).toBeUndefined();
      expect(detector.check({ ...list, url: list.url + i }, parseBatch([{ type: "navigate", url: list.url }]))).toBeUndefined();
    }
  });

  it("allows repeated actions making text, control or scroll progress", () => {
    const detector = new LoopDetector();
    for (let i = 0; i < 300; i++) {
      expect(detector.check({ ...list, text: "Page " + i }, next)).toBeUndefined();
    }
    for (let i = 0; i < 300; i++) {
      expect(detector.check({ ...list, elements: [{ ...list.elements[0]!, value: String(i) }] }, next)).toBeUndefined();
    }
    for (let i = 0; i < 300; i++) {
      expect(detector.check({ ...list, scroll: { x: 0, y: i } }, parseBatch([{ type: "scroll", direction: "down" }]))).toBeUndefined();
    }
  });

  it("allows a different approach but halts endless jitter on an unchanged screen", () => {
    const detector = new LoopDetector();
    for (let i = 0; i < 8; i++) {
      expect(detector.check(list, parseBatch([{ type: "click", target: { x: 10 + i, y: 10 } }]))).toBeUndefined();
    }
    expect(detector.check(list, next)).toContain("without a visible change");
  });

  it("treats variations of invalid actions as no progress", () => {
    const detector = new LoopDetector();
    detector.check(list, []);
    detector.check(list, parseBatch([{ type: "nope" }]));
    expect(detector.check(list, parseBatch([{ type: "invalid" }]))).toContain("3 times");
  });
});
