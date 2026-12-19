import type { ProviderClient } from "../providers/types";
import type { Draft } from "./templates";
import { valid } from "./library";
import { validTiming } from "./schedule";

const system = [
  "Convert a request into a reusable Scout workflow. Only produce JSON, never perform actions.",
  'Schema: {"name":"short descriptive name","steps":["one specific goal per step"],"timing":{"frequency":"daily","time":"09:00","weekday":1}}.',
  "Use 1 to 12 single-line steps, each under 2000 characters. Name under 60 characters. Write in the user's language.",
  "Scout uses one browser tab. Each step sees the page and recent results. Preserve explicit constraints. Do not invent recipients, purchases, commitments or permissions.",
  "Use {{input name}} for missing user-supplied values, using only English letters, numbers, spaces, underscores and hyphens. Never ask for passwords or payment details.",
  "Omit timing unless recurrence was requested. Supported frequencies are hourly, daily, weekdays and weekly. Use local 24-hour HH:MM, weekday 0 Sunday through 6 Saturday. Default to 09:00 and Monday if unspecified. Do not put timing instructions into steps.",
].join("\n");

export function parseDraft(text: string): Draft {
  const invalid = new Error("Scout couldn’t draft a valid plan. Try describing the goal and the desired result.");
  let data: Draft;
  try {
    data = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch { throw invalid; }
  if (!data || !valid({ id: "draft", revision: "1", name: data.name, steps: data.steps, review: false, minutes: 15 }) ||
      data.steps.some((s) => /[\r\n]/.test(s)) || /[\r\n]/.test(data.name)) throw invalid;
  const draft: Draft = { name: data.name.trim(), steps: data.steps.map((s) => s.trim()) };
  if (data.timing && validTiming(data.timing)) {
    const { frequency, time, weekday } = data.timing;
    draft.timing = { frequency, time, weekday };
  }
  return draft;
}

export async function draftWorkflow(client: ProviderClient, model: string, description: string): Promise<Draft> {
  if (!description.trim() || description.length > 4000) throw new Error("Describe the workflow in up to 4,000 characters.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    let text = "";
    for await (const e of client.stream({ model, system, messages: [{ role: "user", content: description.trim() }], maxTokens: 2400, signal: controller.signal })) {
      if (e.type === "text") text += e.delta;
    }
    return parseDraft(text);
  } finally { clearTimeout(timer); }
}
