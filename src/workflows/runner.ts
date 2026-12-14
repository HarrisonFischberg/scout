import type { TaskOutcome } from "../agent/task";
import type { AgentControl } from "../agent/control";
import type { Checkpoint, Workflow } from "./library";

export const WORKFLOW_TOKENS = 400_000;
export interface Plan {
  workflow: Workflow;
  steps: string[];
  start: number;
}
interface RunDeps {
  control: AgentControl;
  now(): number;
  checkpoint(next?: Checkpoint): Promise<void>;
  pauseRequested?(): boolean;
  progress(label: string): void;
  execute(goal: string, previous: string, remaining: number): Promise<TaskOutcome>;
}

/** A fresh observation and model conversation per stage. Only explicit,
 * successful finishes advance the cursor. Never retry a page action. */
export async function runWorkflow(plan: Plan, deps: RunDeps): Promise<TaskOutcome> {
  const { workflow, steps, start } = plan;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const results: string[] = [];
  const summary = (message: string) => [...results, message].filter(Boolean).join("\n\n");
  const deadline = deps.now() + workflow.minutes * 60_000;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    deps.control.stop();
  }, workflow.minutes * 60_000);
  const stopped = (): TaskOutcome => expired || deps.now() >= deadline
    ? { status: "step_budget", summary: summary("Time limit reached. Review the page before resuming in Workflows."), usage }
    : { status: "stopped", summary: summary("Stopped. Check the last step before resuming."), usage };
  try {
    for (let i = start; i < steps.length; i++) {
      if (deps.control.isStopped || deps.now() >= deadline) return stopped();
      const remaining = WORKFLOW_TOKENS - usage.inputTokens - usage.outputTokens;
      if (remaining <= 0) return { status: "token_budget", summary: summary("Workflow token limit reached."), usage };
      const label = "Step " + (i + 1) + " of " + steps.length;
      await deps.checkpoint({ index: i, phase: "started", at: deps.now() });
      if (deps.control.isStopped || deps.now() >= deadline) return stopped();
      deps.progress(label);
      const out = await deps.execute(steps[i]!, results.join("\n\n").slice(-6000), remaining);
      usage.inputTokens += out.usage.inputTokens;
      usage.outputTokens += out.usage.outputTokens;
      if (deps.control.isStopped || deps.now() >= deadline) return stopped();
      if (out.status !== "done") return { ...out, summary: summary(label + " ended early. " + out.summary), usage };
      results.push("**" + label + "**\n\n" + out.summary);
      const more = i + 1 < steps.length;
      await deps.checkpoint(more ? { index: i + 1, phase: "ready", at: deps.now() } : undefined);
      if (more && (workflow.review || deps.pauseRequested?.())) {
        return { status: "paused", summary: summary("Paused for review. Open Workflows to continue at step " + (i + 2) + "."), usage };
      }
    }
    return { status: "done", summary: summary(""), usage };
  } catch {
    return { status: "error", summary: summary("Workflow interrupted. Check the page and the saved checkpoint before continuing."), usage };
  } finally {
    clearTimeout(timer);
  }
}
