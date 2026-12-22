// Shared between the popup, the worker, and the injected content scripts.
// Kept free of side effects so importing it never runs content-script setup
// in the popup or the worker.
import type { Action } from "./actions/executor";
import type { Target, TaskAction } from "./actions/vocabulary";

export type ContentRequest =
  // Coupon runs ask for more of the page (order summaries sit late in it); the content script caps both.
  | { type: "scout:snapshot"; maxElements?: number; maxTextChars?: number; couponScope?: boolean; taskScope?: boolean }
  // `show`: coupon runs draw a pointer that moves to, presses and types into the element.
  // `aboveSheet`: iPhone, where the panel's sheet covers the bottom half; the element goes to the top part.
  | { type: "scout:act"; action: Action; show?: boolean; aboveSheet?: boolean }
  // Part 3 Scout mode (src/actions/task-dom.ts): what is at a target, and one allow-listed action.
  | { type: "scout:task-probe"; target: Target | "focused" }
  | { type: "scout:task-act"; action: TaskAction }
  /** Resolves once the page has stopped changing (or a short time limit passed). */
  | { type: "scout:task-settle" }
  // Store cart API (Shopify, WooCommerce, BigCommerce), T031/T040: same-origin, user's session, never checkout.
  | { type: "scout:cart-info" }
  | { type: "scout:cart-update"; discount: string }
  // Codes the store's home page advertises (same origin); only the codes and the words around them come back.
  | { type: "scout:store-codes" }
  // Codes this page shows anywhere, hidden parts included (src/coupons/page-codes.ts); only codes and nearby words come back.
  | { type: "scout:page-codes" }
  // How the page names the store (meta tags), to identify the merchant behind a checkout host.
  | { type: "scout:page-meta" }
  | { type: "scout:reload" };

/** Global the content script registers its handler under (isolated world). */
export const CONTENT_HANDLER = "__safariScoutHandle";

/** Part 3: the scouting overlay's handler (src/overlay.ts), same isolated world. */
export const OVERLAY_HANDLER = "__safariScoutOverlay";

export type OverlayRequest =
  | { type: "overlay:show"; taskId: string; state: "running" | "waiting"; panelOpen?: boolean }
  | { type: "overlay:state"; state: "running" | "waiting"; panelOpen?: boolean }
  | { type: "overlay:marker"; x: number; y: number }
  | { type: "overlay:hide" }
  | { type: "overlay:status" };
