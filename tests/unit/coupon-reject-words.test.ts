import { describe, expect, it } from "vitest";
import { storeReply } from "../../src/coupons/form";

// Review 2026-12-10: "already used" wording was added for the checkout check
// (coupon plan step 9). Ordinary promo terms must not read as a refusal.
describe("store replies about used codes", () => {
  it.each([
    "This discount code has already been used.",
    "Sorry, this code was already redeemed.",
    "This coupon has reached its usage limit.",
    "That code has been used up.",
    "You have already used this code.",
  ])("reads %j as a refusal", (text) => {
    expect(storeReply(text)).toBe("rejected");
  });
  it.each([
    "Usage limit: 1 per customer",
    "Usage limits apply. See terms.",
    "Code applied! Usage limit: 1 per customer",
    "WIN20 applied - you have already used 1 of 3 uses",
    "Points already redeemed: 0",
  ])("does not read %j as a refusal", (text) => {
    expect(storeReply(text)).not.toBe("rejected");
  });
});
