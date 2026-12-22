import { ProviderError, errorDetail, errorFromStatus } from "./errors";
import { withRetry } from "./retry";
import { readSse } from "./sse";
import type { ChatMessage, ChatRequest, ProviderClient, ProviderConfig, StreamEvent, Usage } from "./types";

const DEFAULT_URL = "https://api.openai.com/v1/responses";

/** Responses API input: string content as is, parts as input_text and data-URL input_image. */
export function openaiInput(messages: ChatMessage[]): unknown[] {
  return messages.map((m) =>
    typeof m.content === "string"
      ? m
      : {
          role: m.role,
          content: m.content.map((p) =>
            p.type === "text"
              ? { type: m.role === "assistant" ? "output_text" : "input_text", text: p.text }
              : { type: "input_image", image_url: "data:" + p.mediaType + ";base64," + p.data },
          ),
        },
  );
}

interface Call {
  callId: string;
  name: string;
  args: string;
}

export function createOpenAI(cfg: ProviderConfig): ProviderClient {
  return {
    id: "openai",
    stream(req: ChatRequest): AsyncGenerator<StreamEvent, void, void> {
      return withRetry(() => attempt(req), { ...(req.signal ? { signal: req.signal } : {}), ...(cfg.sleep ? { sleep: cfg.sleep } : {}) });
    },
  };

  async function* attempt(req: ChatRequest): AsyncGenerator<StreamEvent, void, void> {
      const force = req.requireTool && req.tools?.length && !req.webSearch && !req.webFetch;
      const tools: Array<Record<string, unknown>> = (req.tools ?? []).map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      const searchBudget = req.webSearch ? req.webSearchMaxUses : undefined;
      if (req.webSearch) tools.push({ type: "web_search", search_context_size: "low" });
      const body = {
        model: req.model,
        stream: true,
        instructions: req.system,
        max_output_tokens: req.maxTokens,
        // Web search is our only built-in tool. Local browser functions are separate.
        max_tool_calls: searchBudget,
        input: openaiInput(req.messages),
        tools: tools.length ? tools : undefined,
        tool_choice: force ? "required" : undefined,
        parallel_tool_calls: force ? false : undefined,
        reasoning: req.effort ? { effort: req.effort } : undefined,
        // The pages each search returned, so a code's page can be checked against them.
        include: req.webSearch ? ["web_search_call.action.sources"] : undefined,
      };
      let res: Response;
      try {
        res = await cfg.fetch(cfg.baseUrl ?? DEFAULT_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: req.signal,
        });
      } catch (err) {
        // A refused request (no consent, src/settings/consent.ts) keeps its reason.
        if (err instanceof ProviderError) throw err;
        throw new ProviderError("openai", "network");
      }
      if (!res.ok) {
        const detail = await errorDetail(res);
        // Some models reject forced calls. Retry once with automatic selection
        // only on a parameter rejection, before receiving any stream events.
        if (force && res.status === 400 && !req.signal?.aborted && /tool[ _-]?choice|parallel[ _-]?tool|forced tool/i.test(detail ?? "")) {
          return yield* createOpenAI(cfg).stream({ ...req, requireTool: false });
        }
        throw errorFromStatus("openai", res, detail);
      }
      if (!res.body) throw new ProviderError("openai", "stream_error");

      const calls = new Map<string, Call>();
      let webSearches = 0;
      let usage: Usage | undefined;
      events: for await (const raw of readSse(res.body)) {
        const ev = raw as Record<string, any>;
        switch (ev.type) {
          case "response.output_text.delta":
            yield { type: "text", delta: ev.delta };
            break;
          case "response.output_text.annotation.added":
            if (ev.annotation?.type === "url_citation" && typeof ev.annotation.url === "string") {
              yield {
                type: "source",
                url: ev.annotation.url,
                ...(typeof ev.annotation.title === "string" ? { title: ev.annotation.title } : {}),
                cite: true,
              };
            }
            break;
          case "response.output_item.done":
            if (ev.item?.type === "reasoning") yield { type: "progress", step: { step: "writing" } };
            if (ev.item?.type === "web_search_call") {
              if (ev.item.action?.type === "search") webSearches++;
              yield { type: "progress", step: { step: "results" } };
            }
            if (ev.item?.type === "web_search_call" && Array.isArray(ev.item.action?.sources)) {
              for (const s of ev.item.action.sources) {
                if (typeof s?.url === "string") yield { type: "source", url: s.url };
              }
            }
            break;
          case "response.output_item.added":
            if (ev.item?.type === "web_search_call") yield { type: "progress", step: { step: "search" } };
            else if (ev.item?.type === "reasoning") yield { type: "progress", step: { step: "thinking" } };
            if (ev.item?.type === "function_call") {
              calls.set(ev.item.id, {
                callId: ev.item.call_id,
                name: ev.item.name,
                args: "",
              });
            }
            break;
          case "response.function_call_arguments.delta": {
            const c = calls.get(ev.item_id);
            if (c) c.args += ev.delta ?? "";
            break;
          }
          case "response.function_call_arguments.done": {
            const c = calls.get(ev.item_id);
            if (!c) break;
            const args: string = ev.arguments ?? c.args;
            let input: unknown;
            try {
              input = args ? JSON.parse(args) : {};
            } catch {
              throw new ProviderError("openai", "stream_error");
            }
            calls.delete(ev.item_id);
            yield { type: "tool_call", id: c.callId, name: c.name, input };
            break;
          }
          case "response.completed":
            {
              // OpenAI caches long prompts on its own; input_tokens already counts the cached part.
              const cached = Number(ev.response?.usage?.input_tokens_details?.cached_tokens) || 0;
              usage = {
                inputTokens: ev.response?.usage?.input_tokens ?? 0,
                outputTokens: ev.response?.usage?.output_tokens ?? 0,
                ...(cached ? { cacheReadTokens: cached } : {}),
              };
            }
            if (calls.size) throw new ProviderError("openai", "stream_error");
            break events;
          case "response.incomplete":
          case "response.failed":
          case "error":
            throw new ProviderError("openai", "stream_error");
        }
      }
      if (!usage) throw new ProviderError("openai", "stream_error");
      yield { type: "usage", usage: webSearches ? { ...usage, webSearches } : usage };
      yield { type: "done" };
  }
}
