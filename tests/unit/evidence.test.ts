import { test, expect } from "vitest";
import { matchingPhrase } from "../../src/chat/evidence";

const phrase = "Returns are accepted within 30 days";
test("locates distinctive wording below the introduction across whitespace", () => {
  expect(matchingPhrase("“" + phrase + ".”", "Welcome! Returns are accepted\nwithin 30 days.")).toBe(phrase);
});
test("rejects duplicate passages, substring matches and weak evidence", () => {
  expect(matchingPhrase(phrase, phrase + " " + phrase)).toBeUndefined();
  expect(matchingPhrase("This item costs over 10", "This item costs over 100")).toBeUndefined();
  expect(matchingPhrase("Returns are easy", "Returns are easy")).toBeUndefined();
  expect(matchingPhrase("No refunds permitted under any circumstances", phrase)).toBeUndefined();
});
