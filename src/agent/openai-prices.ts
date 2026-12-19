import { priceFor, type ModelPrice } from "../cost";

// Standard uncached USD rates per million tokens, checked 2026-12-16.
// https://developers.openai.com/api/docs/pricing.md
// Also checked exact model pages under https://developers.openai.com/api/docs/models/
// for gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro and gpt-4.1-nano.
const standard = (inputPerMTok: number, outputPerMTok: number): ModelPrice => ({ inputPerMTok, outputPerMTok });
function tiered(input: number, output: number): ModelPrice {
  return { ...standard(input, output), longPrompt: { overInputTokens: 272_000, inputPerMTok: input * 2, outputPerMTok: output * 1.5 } };
}
const OPENAI: Record<string, ModelPrice> = {
  "gpt-6.3-astra": tiered(8, 40),
  "gpt-6.2-astra": tiered(8, 40),
  "gpt-6-astra": tiered(10, 50),
  "gpt-6.2-sol": tiered(2, 10),
  "gpt-6.1-sol": tiered(2, 10),
  "gpt-6-sol": tiered(2, 10),
  "gpt-6.1-terra": tiered(1, 5),
  "gpt-6-luna": tiered(0.1, 0.5),
  "gpt-5.6-sol": tiered(5, 30),
  "gpt-5.6-terra": tiered(2, 12),
  "gpt-5.6-luna": tiered(0.2, 1.2),
  "gpt-5.5": tiered(5, 30),
  "gpt-5.5-pro": tiered(30, 180),
  "gpt-5.4": tiered(2.5, 15),
  "gpt-5.4-pro": tiered(30, 180),
  "gpt-5.4-mini": standard(0.75, 4.5),
  "gpt-5.4-nano": standard(0.2, 1.25),
  "gpt-5.2": standard(1.75, 14),
  "gpt-5.2-pro": standard(21, 168),
  "gpt-5.1": standard(1.25, 10),
  "gpt-5": standard(1.25, 10),
  "gpt-5-mini": standard(0.25, 2),
  "gpt-5-nano": standard(0.05, 0.4),
  "gpt-5-pro": standard(15, 120),
  "gpt-4.1-nano": standard(0.1, 0.4),
  "gpt-4.1": standard(2, 8),
  "gpt-4.1-mini": standard(0.4, 1.6),
  "gpt-4o": standard(2.5, 10),
  "gpt-4o-mini": standard(0.15, 0.6),
};

export function scoutPriceFor(model: string): ModelPrice | undefined {
  if (model.startsWith("claude-")) return priceFor(model);
  if (model.startsWith("gpt-")) return OPENAI[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  return undefined;
}
