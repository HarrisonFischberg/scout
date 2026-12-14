import { describe, expect, it, vi } from "vitest";
import { AgentControl } from "../../src/agent/control";
import { expand, variables, valid, type Checkpoint, type Workflow } from "../../src/workflows/library";
import { runWorkflow, WORKFLOW_TOKENS } from "../../src/workflows/runner";

const template: Workflow = {
  id: "one", revision: "rev", name: "Review", steps: ["Read {{ item }}", "Compare {{item}} at {{store}}"], minutes: 5, review: false,
};
const input = { id: "one", revision: "rev", start: 0, values: ["Book", "Example"] };
const plan = { workflow: template, start: 0, steps: expand(template, input) };
const outcome = { status: "done" as const, summary: "Verified", usage: { inputTokens: 7, outputTokens: 3 } };
function harness() {
  const checkpoints: (Checkpoint | undefined)[] = [];
  return {
    control: new AgentControl(), now: () => Date.now(),
    checkpoint: async (c?: Checkpoint) => { checkpoints.push(c); },
    progress: vi.fn(),
    execute: vi.fn(async (_goal: string, _previous: string, _remaining: number) => outcome),
    checkpoints,
  };
}

describe("workflow templates", () => {
  it("collects inputs in order, substitutes literal text once and rejects stale runs", () => {
    expect(variables(template.steps)).toEqual(["item", "store"]);
    expect(expand(template, { ...input, values: ["{{store}}", "$&"] })).toEqual(["Read {{store}}", "Compare {{store}} at $&"]);
    expect(() => expand(template, { ...input, revision: "old" })).toThrow();
    expect(() => expand(template, { ...input, start: -1 })).toThrow();
    expect(() => expand(template, { ...input, values: ["", ""] })).toThrow();
    expect(valid({ ...template, steps: Array(13).fill("step") })).toBe(false);
    expect(valid({ ...template, minutes: 1000 })).toBe(false);
  });

  it("writes checkpoints before execution, passes earlier findings and totals usage", async () => {
    const h = harness();
    expect(await runWorkflow(plan, h)).toMatchObject({ status: "done", usage: { inputTokens: 14, outputTokens: 6 } });
    expect(h.checkpoints.map((c) => c && [c.index, c.phase])).toEqual([[0, "started"], [1, "ready"], [1, "started"], undefined]);
    expect(h.execute.mock.calls[1]).toEqual(["Compare Book at Example", expect.stringContaining("Verified"), WORKFLOW_TOKENS - 10]);
  });

  it("does not execute when the checkpoint cannot be saved", async () => {
    const h = harness();
    h.checkpoint = async () => { throw new Error("unavailable"); };
    expect((await runWorkflow(plan, h)).status).toBe("error");
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("pauses at the next boundary and resumes without replaying a finished step", async () => {
    const h = harness();
    const out = await runWorkflow(plan, { ...h, pauseRequested: () => true });
    expect(out.status).toBe("paused");
    expect(h.checkpoints[1]).toMatchObject({ index: 1, phase: "ready" });
    expect((await runWorkflow({ ...plan, start: 1 }, h)).status).toBe("done");
    expect(h.execute.mock.calls.map((c) => c[0])).toEqual(plan.steps);
  });

  it("enforces the total token budget across steps", async () => {
    const h = harness();
    h.execute.mockResolvedValueOnce({ ...outcome, usage: { inputTokens: WORKFLOW_TOKENS, outputTokens: 1 } });
    expect((await runWorkflow(plan, h)).status).toBe("token_budget");
    expect(h.execute).toHaveBeenCalledTimes(1);
  });

  it("interrupts the in-flight step at the wall clock limit", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.execute.mockImplementation(async () => {
        await h.control.sleep(600_000);
        return outcome;
      });
      const result = runWorkflow(plan, h);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await result).toMatchObject({ status: "step_budget" });
      expect(h.control.isStopped).toBe(true);
      expect(h.checkpoints).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
