import { ProviderError, errorDetail, errorFromStatus } from "./errors";
import { withRetry } from "./retry";
import { readSse } from "./sse";
import type { ChatMessage, ChatRequest, ProviderClient, ProviderConfig, StreamEvent } from "./types";
import { bareHost } from "../permissions/gate";

const DEFAULT_URL = "https://api.anthropic.com/v1/messages";

/** Messages API shape: string content as is, parts as text and base64 image blocks. */
export function anthropicMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) =>
    typeof m.content === "string"
      ? m
      : {
          role: m.role,
          content: m.content.map((p) =>
            p.type === "text" ? { type: "text", text: p.text } : { type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data } },
          ),
        },
  );
}

const EPHEMERAL = { type: "ephemeral" } as const;

/**
 * Prompt caching (claude-api skill, shared/prompt-caching.md). The prompt
 * renders tools, then system, then messages; a cache entry is the exact bytes
 * up to a breakpoint, so only the stable front of the prompt is marked:
 *
 * 1. The system prompt's block: caches tools and system together, read by
 *    every later request of the same kind (chat follow-ups, agent steps).
 * 2. The last block before the newest message: the conversation so far, read
 *    by the next request, which only appends to it. Chat history is plain
 *    question and answer turns, so a follow-up reads it even though the page
 *    goes with the newest message only (src/chat/prompt.ts buildMessages).
 * 3. Top-level automatic caching: the newest message too (a page, a video
 *    transcript, the agent's view), read by the next round of the same answer
 *    (tool rounds, resumed server-tool turns, the agent's next step).
 *
 * Three of the four breakpoints a request may carry. Every string content is
 * sent as a text block so a message renders the same whether it is marked or
 * not. A prefix under the model's minimum (512 tokens on current models, up to
 * 4,096 on older ones) is silently not cached and costs nothing extra; the
 * 5-minute default lifetime fits chat follow-ups and agent steps.
 */
function withCache(system: string | undefined, messages: Array<Record<string, any>>): { system: unknown; messages: Array<Record<string, any>> } {
  const blocks = messages.map((m) => ({ ...m, content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : [...(m.content as Array<Record<string, unknown>>)] }));
  const before = blocks[blocks.length - 2];
  const last = before?.content.length ? before.content.length - 1 : -1;
  if (before && last >= 0) before.content[last] = { ...before.content[last], cache_control: EPHEMERAL };
  return { system: system ? [{ type: "text", text: system, cache_control: EPHEMERAL }] : system, messages: blocks };
}

interface Block {
  kind: "text" | "tool_use";
  id?: string;
  name?: string;
  json: string;
}

type RawBlock = Record<string, unknown>;

/**
 * The page a citation points to. Web search citations carry `url`; with
 * dynamic filtering (web_search_20260209) results reach the model as search
 * result blocks, whose citations carry the page in `source` instead (owner
 * report 2026-10-29: such answers showed "[12-1]" and no sources).
 */
export function citationPage(c: unknown): { url: string; title?: string } | null {
  const o = (c ?? {}) as Record<string, unknown>;
  const url = typeof o.url === "string" ? o.url : typeof o.source === "string" ? o.source : "";
  if (!/^https?:\/\//i.test(url)) return null;
  const title = typeof o.title === "string" && o.title ? o.title : typeof o.document_title === "string" && o.document_title ? o.document_title : undefined;
  return { url, ...(title ? { title } : {}) };
}

/**
 * Server tools (web search, web fetch) run in a loop on Anthropic's side that
 * ends the turn with stop_reason "pause_turn" after a set number of steps,
 * often before the model has written its answer. The turn goes on when it is
 * sent back unchanged as the last assistant message; at most this many times.
 */
export const MAX_RESUMES = 4;
/** Limit each coupon fetch independently, since one pass can open many pages. */
export const FETCH_MAX_CONTENT_TOKENS = 8_000;

/** The assistant turn as the API expects it back: no empty text blocks or null fields. */
function resumable(content: Array<RawBlock | undefined>): RawBlock[] {
  const out: RawBlock[] = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === "text") {
      if (typeof b.text !== "string" || b.text === "") continue;
      const citations = Array.isArray(b.citations) && b.citations.length ? b.citations : undefined;
      out.push({ type: "text", text: b.text, ...(citations ? { citations } : {}) });
    } else out.push(b);
  }
  return out;
}

export function createAnthropic(cfg: ProviderConfig): ProviderClient {
  return {
    id: "anthropic",
    stream(req: ChatRequest): AsyncGenerator<StreamEvent, void, void> {
      return withRetry(() => attempt(req), { ...(req.signal ? { signal: req.signal } : {}), ...(cfg.sleep ? { sleep: cfg.sleep } : {}) });
    },
  };

  async function* attempt(req: ChatRequest): AsyncGenerator<StreamEvent, void, void> {
      const force = req.requireTool && req.tools?.length && !req.webSearch && !req.webFetch;
      const tools: Array<Record<string, unknown>> = (req.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      if (req.webSearch) tools.push({ type: "web_search_20260209", name: "web_search", max_uses: req.webSearchMaxUses ?? 3 });
      // Web fetch only opens URLs already in the conversation (search results,
      // or pages the request names; it works without the search tool).
      // Citations on, so quoted passages come back as page text; page size
      // bounded so one long page cannot eat the budget.
      if (req.webFetch) {
        tools.push({
          type: "web_fetch_20260209",
          name: "web_fetch",
          max_uses: req.webFetchMaxUses ?? req.webSearchMaxUses ?? 3,
          citations: { enabled: true },
          max_content_tokens: FETCH_MAX_CONTENT_TOKENS,
        });
      }
      let inputTokens = 0;
      let outputTokens = 0;
      let webSearches = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      const cache = req.cache !== false;
      // Marked once from the request's own messages, so a resumed turn keeps the same breakpoints.
      const sent = cache ? withCache(req.system, anthropicMessages(req.messages) as Array<Record<string, any>>) : { system: req.system, messages: anthropicMessages(req.messages) };
      // Earlier parts of a paused turn, sent back so the server resumes it.
      let paused: RawBlock[] = [];
      let container: string | undefined;
      for (let round = 0; ; round++) {
        const messages: unknown[] = [...sent.messages];
        if (paused.length) messages.push({ role: "assistant", content: paused });
        const body = {
          model: req.model,
          max_tokens: req.maxTokens,
          stream: true,
          ...(cache ? { cache_control: EPHEMERAL } : {}),
          system: sent.system,
          messages,
          tools: tools.length ? tools : undefined,
          tool_choice: force ? { type: "any", disable_parallel_tool_use: true } : undefined,
          output_config: req.effort ? { effort: req.effort } : undefined,
          container: paused.length ? container : undefined,
        };
        let res: Response;
        try {
          res = await cfg.fetch(cfg.baseUrl ?? DEFAULT_URL, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": cfg.apiKey,
              "anthropic-version": "2023-06-01",
              // Calls come from the extension's browser origin with the user's own
              // key (BYOK); the API rejects browser-origin requests without this
              // opt-in (the official SDK sends it for dangerouslyAllowBrowser).
              "anthropic-dangerous-direct-browser-access": "true",
            },
            body: JSON.stringify(body),
            signal: req.signal,
          });
        } catch (err) {
          // A refused request (no consent, src/settings/consent.ts) keeps its reason.
          if (err instanceof ProviderError) throw err;
          throw new ProviderError("anthropic", "network");
        }
        if (!res.ok) {
          const detail = await errorDetail(res);
          // Some models reject forced calls. Retry once with automatic selection
          // only on a parameter rejection, before receiving any stream events.
          if (round === 0 && force && res.status === 400 && !req.signal?.aborted && /tool[ _-]?choice|parallel[ _-]?tool|forced tool/i.test(detail ?? "")) {
            return yield* createAnthropic(cfg).stream({ ...req, requireTool: false });
          }
          throw errorFromStatus("anthropic", res, detail);
        }
        if (!res.body) throw new ProviderError("anthropic", "stream_error");

        const blocks = new Map<number, Block>();
        const content: Array<RawBlock | undefined> = [];
        // Pages the model asked the fetch tool for, by tool call id, so a failed
        // fetch (whose result names no page) can still be reported.
        const asked = new Map<string, string>();
        let respOut = 0;
        let respSearches = 0;
        let stop: string | undefined;
        let finished = false;
        events: for await (const raw of readSse(res.body)) {
          const ev = raw as Record<string, any>;
          switch (ev.type) {
            case "message_start": {
              // input_tokens is only the part after the last cache hit; the prompt is all three.
              const u = ev.message?.usage ?? {};
              const read = Number(u.cache_read_input_tokens) || 0;
              const wrote = Number(u.cache_creation_input_tokens) || 0;
              inputTokens += (u.input_tokens ?? 0) + read + wrote;
              cacheReadTokens += read;
              cacheWriteTokens += wrote;
              respOut = ev.message?.usage?.output_tokens ?? 0;
              if (typeof ev.message?.container?.id === "string") container = ev.message.container.id;
              break;
            }
            case "content_block_start": {
              const cb = ev.content_block ?? {};
              if (cb.type === "web_fetch_tool_result") {
                const url = typeof cb.content?.url === "string" ? cb.content.url : asked.get(String(cb.tool_use_id ?? ""));
                if (cb.content?.type === "web_fetch_tool_result_error") {
                  if (url) yield { type: "fetch", url, ok: false, error: typeof cb.content.error_code === "string" ? cb.content.error_code : "error" };
                } else if (url) {
                  // The fetched document's text travels with the result: page
                  // text the coupon finder checks codes against.
                  const doc = cb.content?.content ?? {};
                  const data = doc?.source?.data;
                  const page = typeof data === "string" && doc?.source?.type === "text" ? data : undefined;
                  yield { type: "fetch", url, ok: true, chars: page?.length ?? 0 };
                  yield { type: "source", url, ...(typeof doc?.title === "string" ? { title: doc.title } : {}), ...(page !== undefined ? { page } : {}) };
                }
              }
              // A failed search comes back as an error object, not a list (owner run
              // 2026-10-19 #237: four searches wrote no code, and nothing said why).
              if (cb.type === "web_search_tool_result" && !Array.isArray(cb.content)) {
                yield { type: "search", ok: false, error: typeof cb.content?.error_code === "string" ? cb.content.error_code : "error" };
              }
              if (cb.type === "web_search_tool_result" && Array.isArray(cb.content)) {
                const results = cb.content.filter((r: { type?: unknown }) => r?.type === "web_search_result").length;
                yield { type: "search", ok: true, results };
                yield { type: "progress", step: { step: "results", ...(results ? { count: results } : {}) } };
                for (const r of cb.content) {
                  if (r?.type === "web_search_result" && typeof r.url === "string") {
                    yield {
                      type: "source",
                      url: r.url,
                      ...(typeof r.title === "string" ? { title: r.title } : {}),
                      ...(typeof r.page_age === "string" ? { age: r.page_age } : {}),
                    };
                  }
                }
              }
              if (cb.type === "thinking" || cb.type === "redacted_thinking") yield { type: "progress", step: { step: "thinking" } };
              content[ev.index] = { ...cb };
              blocks.set(ev.index, {
                kind: cb.type === "tool_use" ? "tool_use" : "text",
                id: cb.id,
                name: cb.name,
                json: "",
              });
              break;
            }
            case "content_block_delta": {
              const d = ev.delta ?? {};
              const kept = content[ev.index];
              if (d.type === "text_delta") {
                yield { type: "text", delta: d.text };
                if (kept) kept.text = String(kept.text ?? "") + d.text;
              } else if (d.type === "citations_delta" && d.citation) {
                const cp = citationPage(d.citation);
                if (cp) yield { type: "source", ...cp, ...(typeof d.citation.cited_text === "string" ? { text: d.citation.cited_text } : {}) };
                if (kept) kept.citations = [...(Array.isArray(kept.citations) ? kept.citations : []), d.citation];
              } else if (d.type === "thinking_delta") {
                if (kept) kept.thinking = String(kept.thinking ?? "") + (d.thinking ?? "");
              } else if (d.type === "signature_delta") {
                if (kept) kept.signature = d.signature;
              } else if (d.type === "input_json_delta") {
                const b = blocks.get(ev.index);
                if (b) b.json += d.partial_json ?? "";
              }
              break;
            }
            case "content_block_stop": {
              const b = blocks.get(ev.index);
              const kept = content[ev.index];
              if (b?.json && kept && /tool_use$/.test(String(kept.type))) {
                try {
                  kept.input = JSON.parse(b.json);
                } catch {
                  throw new ProviderError("anthropic", "stream_error");
                }
              }
              // The cited text is complete: say which pages it cites, once each.
              if (kept?.type === "text" && Array.isArray(kept.citations)) {
                const seen = new Set<string>();
                for (const c of kept.citations) {
                  const cp = citationPage(c);
                  if (cp && !seen.has(cp.url)) {
                    seen.add(cp.url);
                    yield { type: "source", ...cp, cite: true };
                  }
                }
              }
              if (kept?.type === "server_tool_use" && kept.name === "web_fetch") {
                const url = (kept.input as { url?: unknown } | undefined)?.url;
                if (typeof url === "string" && url) asked.set(String(kept.id ?? ""), url);
                yield { type: "progress", step: { step: "fetch", ...(typeof url === "string" && bareHost(url) ? { detail: bareHost(url) } : {}) } };
              }
              if (kept?.type === "server_tool_use" && kept.name === "web_search") {
                const query = (kept.input as { query?: unknown } | undefined)?.query;
                yield { type: "progress", step: { step: "search", ...(typeof query === "string" && query.trim() ? { detail: query.trim() } : {}) } };
              }
              // Thinking done: the answer's words come next.
              if (kept?.type === "thinking" || kept?.type === "redacted_thinking") yield { type: "progress", step: { step: "writing" } };
              if (b?.kind === "tool_use") {
                let input: unknown;
                try {
                  input = b.json ? JSON.parse(b.json) : {};
                } catch {
                  throw new ProviderError("anthropic", "stream_error");
                }
                yield { type: "tool_call", id: b.id ?? "", name: b.name ?? "", input };
              }
              blocks.delete(ev.index);
              break;
            }
            case "message_delta":
              respOut = ev.usage?.output_tokens ?? respOut;
              respSearches = ev.usage?.server_tool_use?.web_search_requests ?? respSearches;
              if (typeof ev.delta?.stop_reason === "string") stop = ev.delta.stop_reason;
              if (typeof ev.delta?.container?.id === "string") container = ev.delta.container.id;
              break;
            case "message_stop":
              finished = true;
              break events;
            case "error": {
              // Overloaded or a server error mid-stream: worth another try if nothing came yet (src/providers/retry.ts).
              const kind = ev.error?.type;
              throw new ProviderError("anthropic", "stream_error", kind === "overloaded_error" ? 529 : kind === "api_error" ? 500 : undefined);
            }
          }
        }
        // A terminal event cannot complete or resume a partially received block.
        if (blocks.size || (!finished && !stop) || stop === "max_tokens" || stop === "model_context_window_exceeded") {
          throw new ProviderError("anthropic", "stream_error");
        }
        outputTokens += respOut;
        webSearches += respSearches;
        if (req.requireTool || stop !== "pause_turn" || round >= MAX_RESUMES || req.signal?.aborted) {
          if (stop) yield { type: "stop", reason: stop };
          break;
        }
        paused = [...paused, ...resumable(content)];
      }
      yield {
        type: "usage",
        usage: {
          inputTokens,
          outputTokens,
          ...(webSearches ? { webSearches } : {}),
          ...(cacheReadTokens ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
        },
      };
      yield { type: "done" };
  }
}
