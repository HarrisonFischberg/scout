import type { Schedule } from "./schedule";
import type { StorageArea } from "../settings/settings";
import { withLock } from "../settings/lock";

export const LIBRARY = "scoutWorkflows";
export const MAX_STEPS = 12;
export const MAX_WORKFLOWS = 50;

export interface Workflow {
  id: string;
  revision: string;
  name: string;
  steps: string[];
  minutes: number;
  review: boolean;
}

export interface Checkpoint {
  index: number;
  phase: "started" | "ready";
  at: number;
}

export interface SavedWorkflow extends Workflow {
  checkpoint?: Checkpoint;
  schedule?: Schedule;
}

export interface WorkflowRun {
  id: string;
  revision: string;
  start: number;
  values: string[];
  checkpointAt?: number;
}

export function valid(w: Workflow): boolean {
  return !!w && typeof w.id === "string" && !!w.id && typeof w.revision === "string" && !!w.revision &&
    typeof w.name === "string" && !!w.name.trim() && w.name.length <= 60 &&
    [5, 15, 30, 60].includes(w.minutes) && typeof w.review === "boolean" &&
    Array.isArray(w.steps) && w.steps.length > 0 && w.steps.length <= MAX_STEPS &&
    w.steps.every((s) => typeof s === "string" && !!s.trim() && s.length <= 2000);
}

const placeholder = /\{\{([\w -]{1,40})\}\}/g;
export function variables(steps: string[]): string[] {
  return [...new Set(steps.flatMap((s) => [...s.matchAll(placeholder)].map((m) => m[1]!.trim())))];
}

export function expand(w: Workflow, run: WorkflowRun): string[] {
  const names = variables(w.steps);
  if (run.id !== w.id || run.revision !== w.revision || !Number.isInteger(run.start) || run.start < 0 || run.start >= w.steps.length ||
      names.length !== run.values.length || run.values.some((v) => !v.trim() || v.length > 500)) throw new Error("Check workflow inputs.");
  return w.steps.map((s) => {
    const step = s.replace(placeholder, (_, name: string) => run.values[names.indexOf(name.trim())]!.trim());
    if (step.length > 4000) throw new Error("Shorten the workflow inputs.");
    return step;
  });
}

export async function library(storage: StorageArea): Promise<SavedWorkflow[]> {
  const items = (await storage.get(LIBRARY))[LIBRARY];
  if (items === undefined) return [];
  if (!Array.isArray(items) || !items.every(valid)) throw new Error("Scout could not read the workflow library.");
  return items as SavedWorkflow[];
}

/** One lock for edits and worker checkpoints. Never recreate a removed or replaced workflow. */
export function change(storage: StorageArea, id: string, revision: string | undefined, update: (old?: SavedWorkflow) => SavedWorkflow | undefined): Promise<void> {
  return withLock(LIBRARY, async () => {
    const all = await library(storage);
    const old = all.find((w) => w.id === id);
    if (old?.revision !== revision) throw new Error("This workflow changed in another window. Reopen Workflows.");
    const next = update(old);
    const rest = all.filter((w) => w.id !== id);
    if (next) {
      if (!valid(next) || next.id !== id) throw new Error("Use a name and 1–12 steps of up to 2,000 characters each.");
      if (rest.length >= MAX_WORKFLOWS) throw new Error("Remove a workflow before adding another.");
      if (rest.some((w) => w.name.toLowerCase() === next.name.toLowerCase())) throw new Error("Choose a different workflow name.");
      rest.unshift(next);
    }
    await storage.set({ [LIBRARY]: rest });
  });
}
