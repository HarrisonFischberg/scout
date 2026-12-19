import { describe, expect, it } from "vitest";
import { createProvider, stripToolMarkup, type ChatRequest } from "../../src/providers";

const request: ChatRequest = {
  model: "test",
  messages: [{ role: "user", content: "Find billing" }],
  tools: [{ name: "act", description: "Act", parameters: { type: "object" } }],
  maxTokens: 256,
  requireTool: true,
};

describe.each(["anthropic", "openai"] as const)("%s agent tool choice", (id) => {
  function fixture(rejection?: string) {
    const bodies: Record<string, unknown>[] = [];
    const provider = createProvider(id, {
      apiKey: "test",
      async fetch(_, init) {
        bodies.push(JSON.parse(String(init.body)));
        if (rejection) return Response.json({ error: { message: rejection } }, { status: 400 });
        const type = id === "anthropic" ? "message_stop" : "response.completed";
        return new Response('data: ' + JSON.stringify({ type }) + '\n\n');
      },
    });
    return { bodies, provider };
  }

  it("requests a single native tool call only in agent mode", async () => {
    const { bodies, provider } = fixture();
    await provider.stream(request).next();
    await provider.stream({ ...request, requireTool: false }).next();
    if (id === "anthropic") expect(bodies[0].tool_choice).toEqual({ type: "any", disable_parallel_tool_use: true });
    else expect(bodies[0]).toMatchObject({ tool_choice: "required", parallel_tool_calls: false });
    expect(bodies[1]).not.toHaveProperty("tool_choice");
    expect(bodies[1]).not.toHaveProperty("parallel_tool_calls");
  });

  it("falls back once when thinking prevents forced tool choice", async () => {
    const { bodies, provider } = fixture("tool_choice unsupported");
    await expect(provider.stream(request).next()).rejects.toMatchObject({ code: "bad_request" });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty("tool_choice");
    expect(bodies[1].tools).toEqual(bodies[0].tools);
  });

  it("does not retry unrelated errors", async () => {
    const { bodies, provider } = fixture("invalid model");
    await expect(provider.stream(request).next()).rejects.toMatchObject({ code: "bad_request" });
    expect(bodies).toHaveLength(1);
  });
});

it("discards echoed or truncated transcript calls, preserving only preceding progress", () => {
  expect(stripToolMarkup('Waiting.\n[tool act {"actions":[{"type":"wait","ms":2000},{"type":"screenshot"}]}]')).toBe("Waiting.");
  expect(stripToolMarkup('[tool finish {"summary":')).toBe("");
  expect(stripToolMarkup("I found [tool kits]")).toBeUndefined();
});
