import { CACHE_WRITE, costAtRates, type ModelPrice } from "../cost";
import type { ChatRequest, Usage } from "../providers/types";
import { DEFAULT_TASK_USD } from "../settings/spending";
import { scoutPriceFor } from "./openai-prices";

// Reserve a token per UTF-8 byte plus message/tool framing. Images are billed
// as visual tokens, independent of base64 size. Allow extra room for tiling.
// A local estimate cannot enforce the provider's actual invoice.
function reserveInput(req: ChatRequest): number {
  const encoder = new TextEncoder();
  const bytes = (s: string) => encoder.encode(s).length;
  const imageTokens = req.model.startsWith("gpt-4o-mini") ? 40_000 : 8192;
  let tokens = 1024 + bytes(req.system ?? "") + bytes(JSON.stringify(req.tools ?? []));
  for (const message of req.messages) {
    tokens += 64;
    if (typeof message.content === "string") tokens += bytes(message.content);
    else for (const part of message.content) tokens += part.type === "image" ? imageTokens : bytes(part.text);
  }
  return tokens;
}

const valid = (value: number) => Number.isFinite(value) && value > 0;

/** One ledger per Scout task, shared across its sequential model calls. */
export class TaskSpending {
  private readonly rates?: ModelPrice;
  private spent = 0;
  constructor(readonly model: string, readonly limitUsd = DEFAULT_TASK_USD, custom?: ModelPrice) {
    const rates = scoutPriceFor(model) ?? custom;
    if (rates && valid(rates.inputPerMTok) && valid(rates.outputPerMTok)) this.rates = rates;
  }
  get priced(): boolean { return !!this.rates; }
  get spentUsd(): number { return this.spent; }
  get remainingUsd(): number { return valid(this.limitUsd) ? Math.max(0, this.limitUsd - this.spent) : 0; }

  private price(input: number) {
    const tier = this.rates?.longPrompt;
    return tier && input > tier.overInputTokens ? tier : this.rates;
  }

  /** Returns the output cap to send, or zero if a useful turn cannot fit. */
  preflight(req: ChatRequest): number {
    if (!this.priced || req.model !== this.model || !Number.isSafeInteger(req.maxTokens) || req.maxTokens <= 0) return 0;
    const input = reserveInput(req);
    const rates = this.price(input)!;
    // Reserve the full cache-write price for a cold Anthropic prompt.
    const factor = req.model.startsWith("claude-") && req.cache !== false ? CACHE_WRITE : 1;
    const available = this.remainingUsd * 1_000_000 - input * rates.inputPerMTok * factor;
    const cap = Math.min(req.maxTokens, Math.floor(available / rates.outputPerMTok));
    return cap >= Math.min(req.maxTokens, 512) ? cap : 0;
  }

  /** Call once per request with the final cap. Missing counters use the full
   * reservation for that side rather than letting unmetered turns run free. */
  charge(req: ChatRequest, reported?: Usage): Usage {
    const inputTokens = reported && Number.isSafeInteger(reported.inputTokens) && reported.inputTokens > 0
      ? reported.inputTokens : reserveInput(req);
    const outputTokens = reported && Number.isSafeInteger(reported.outputTokens) && reported.outputTokens > 0
      ? reported.outputTokens : req.maxTokens;
    if (!this.rates || req.model !== this.model) throw new Error("Scout needs token rates for the selected model.");
    const usage: Usage = { inputTokens, outputTokens };
    const read = reported?.cacheReadTokens ?? 0;
    const wrote = reported?.cacheWriteTokens ?? 0;
    if (Number.isSafeInteger(read) && Number.isSafeInteger(wrote) && read >= 0 && wrote >= 0 && read + wrote <= inputTokens) {
      if (read) usage.cacheReadTokens = read;
      if (wrote) usage.cacheWriteTokens = wrote;
    }
    this.spent += costAtRates(this.rates, usage);
    return usage;
  }
}
