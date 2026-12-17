import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { AnthropicLlm, DEFAULT_ANTHROPIC_MODEL } from "../src/anthropic/index.js";
import { LlmAbortedError, type LlmRequest } from "../src/llm.js";

function fakeClient(create: (...args: unknown[]) => Promise<unknown>) {
  return { beta: { messages: { create: vi.fn(create) } } } as unknown as Anthropic & {
    beta: { messages: { create: ReturnType<typeof vi.fn> } };
  };
}

const request = (): LlmRequest => ({
  system: "system",
  user: "{}",
  jsonSchema: { type: "object" },
  signal: new AbortController().signal,
});

describe("AnthropicLlm", () => {
  it("asks for structured JSON output with server-side fallback", async () => {
    const client = fakeClient(() =>
      Promise.resolve({
        stop_reason: "end_turn",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: ' {"a":1} ' },
        ],
      }),
    );
    const llm = new AnthropicLlm({ apiKey: "", client });
    expect(llm.name).toBe(`anthropic:${DEFAULT_ANTHROPIC_MODEL}`);
    const req = request();
    expect(await llm.complete(req)).toEqual({ kind: "ok", text: '{"a":1}' });
    const [params, options] = client.beta.messages.create.mock.calls[0] as [
      Record<string, unknown>,
      { signal: AbortSignal },
    ];
    expect(params).toMatchObject({
      model: "claude-opus-5-5",
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: "system",
      messages: [{ role: "user", content: "{}" }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: { type: "object" } } },
    });
    expect(options.signal).toBe(req.signal);
  });

  it("reports a refusal", async () => {
    const llm = new AnthropicLlm({
      apiKey: "",
      client: fakeClient(() => Promise.resolve({ stop_reason: "refusal", content: [] })),
    });
    expect(await llm.complete(request())).toEqual({ kind: "refused" });
  });

  it("turns an abort into LlmAbortedError and passes other errors on", async () => {
    const aborted = new AnthropicLlm({
      apiKey: "",
      client: fakeClient(() => Promise.reject(new APIUserAbortError())),
    });
    await expect(aborted.complete(request())).rejects.toBeInstanceOf(LlmAbortedError);
    const failing = new AnthropicLlm({
      apiKey: "",
      client: fakeClient(() => Promise.reject(new Error("overloaded"))),
    });
    await expect(failing.complete(request())).rejects.toThrow("overloaded");
  });

  it("needs a key when no client is given", () => {
    expect(() => new AnthropicLlm({ apiKey: " " })).toThrow(/key/);
  });
});
