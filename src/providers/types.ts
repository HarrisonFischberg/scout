// Provider layer (T005): one interface over Anthropic Messages and OpenAI
// Responses. Callers pass `fetch` so tests never touch the network.
import type { ServerStep } from "../chat/steps";

export type ProviderId = "anthropic" | "openai";

/**
 * How hard the model thinks before answering. Anthropic sends it as
 * `output_config.effort` (all five levels, per model), OpenAI as
 * `reasoning.effort` (low, medium, high on reasoning models).
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  parameters: Record<string, unknown>;
}

/** Part of a user turn. Images are base64 without the data: prefix (Part 2: screenshots). */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/jpeg" | "image/png"; data: string };

export interface ChatMessage {
  role: "user" | "assistant";
  /** A string, or parts for a user turn that carries an image. */
  content: string | ContentPart[];
}

/** The text of a message's content (image parts left out). */
export function textOf(content: string | ContentPart[]): string {
  return typeof content === "string" ? content : content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

/**
 * A model may imitate a transcript instead of calling a tool. Keep only
 * progress text before the first marker, even for incomplete or nested JSON.
 * Text from a page can be echoed here, so never parse it into actions.
 */
export function stripToolMarkup(text: string): string | undefined {
  const index = text.search(/\[\s*tool\s+(?:act|finish)\b/i);
  return index < 0 ? undefined : text.slice(0, index).trim();
}

export interface ChatRequest {
  model: string;
  system?: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** Ask for one native call per agent turn where supported. */
  requireTool?: boolean;
  maxTokens: number;
  /** Omitted: the model's default effort. */
  effort?: Effort;
  /** Enable the provider's own server-side web search tool (T019). */
  webSearch?: boolean;
  /** Search budget per request. OpenAI caps all built-in calls, including page opens. Anthropic defaults to 3. */
  webSearchMaxUses?: number;
  /** Also let the model read pages it found (Anthropic web fetch). */
  webFetch?: boolean;
  /** Max page fetches per request (Anthropic `max_uses`). Default: `webSearchMaxUses`. */
  webFetchMaxUses?: number;
  /**
   * Anthropic prompt caching (src/providers/anthropic.ts), on unless false.
   * Off for a request whose prompt is never sent again (a one-shot request,
   * or parallel passes that cannot read each other's cache), where the cache
   * write would only add its premium. OpenAI caches on its own either way.
   */
  cache?: boolean;
  signal?: AbortSignal;
}

export interface Usage {
  /** Estimated Scout charges summed per model request, including any custom rate. */
  estimatedUsd?: number;
  /** Every prompt token, cached or not (so budgets and long-prompt pricing see the whole prompt). */
  inputTokens: number;
  outputTokens: number;
  /** Server-side search actions (excludes page opens and in-page finds). Absent when none ran. */
  webSearches?: number;
  /** Part of `inputTokens` read from the prompt cache. Absent when none. */
  cacheReadTokens?: number;
  /** Part of `inputTokens` written to the prompt cache (Anthropic). Absent when none. */
  cacheWriteTokens?: number;
}

/** Adds `more` into `into`; optional counts stay absent while zero. */
export function addUsage(into: Usage, more: Usage): void {
  into.inputTokens += more.inputTokens;
  into.outputTokens += more.outputTokens;
  if (more.webSearches) into.webSearches = (into.webSearches ?? 0) + more.webSearches;
  if (more.cacheReadTokens) into.cacheReadTokens = (into.cacheReadTokens ?? 0) + more.cacheReadTokens;
  if (more.cacheWriteTokens) into.cacheWriteTokens = (into.cacheWriteTokens ?? 0) + more.cacheWriteTokens;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  /**
   * A page the provider's web search returned, fetched, or cited. `text` is
   * the quoted passage of a citation; `page` is the text of a page the
   * model fetched (Anthropic web fetch); `age` is the search result's age.
   * `cite` marks the point in the answer text that cites this page (sent
   * after the cited text), so the panel can link it there.
   */
  | { type: "source"; url: string; title?: string; text?: string; page?: string; age?: string; cite?: true }
  /**
   * The outcome of a page the model asked the provider to fetch (Anthropic
   * web fetch): `ok` with the text length, or the provider's error code
   * ("url_not_accessible" for a 403, "unavailable", …). A failed fetch is
   * never a source.
   */
  | { type: "fetch"; url: string; ok: boolean; chars?: number; error?: string }
  /**
   * One web search the provider ran (Anthropic): how many results it
   * returned, or its error code ("max_uses_exceeded", "too_many_requests",
   * …). A failed search returns HTTP 200 with an error block, not an error.
   */
  | { type: "search"; ok: boolean; results?: number; error?: string }
  /** A big step of the work as it starts (a search, a fetch, thinking, writing), for the panel's step line (src/chat/steps.ts). */
  | { type: "progress"; step: ServerStep }
  /** Why the model's turn ended ("end_turn", "max_tokens", "pause_turn" after the last resume, "refusal"). */
  | { type: "stop"; reason: string }
  | { type: "usage"; usage: Usage }
  | { type: "done" };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ProviderClient {
  /** "apple": Apple's on-device model (src/providers/apple.ts), used when no key is saved. */
  readonly id: ProviderId | "apple";
  stream(req: ChatRequest): AsyncGenerator<StreamEvent, void, void>;
}

export interface ProviderConfig {
  apiKey: string;
  fetch: FetchLike;
  /** Overridable for tests only. */
  baseUrl?: string;
  /** The wait between retries (src/providers/retry.ts). Overridable for tests only. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
