// Node/server only: the Claude API adapter. Not exported from the package root (the app never holds an
// API key; it calls the backend or answers from the KB offline).

import Anthropic, { APIUserAbortError } from "@anthropic-ai/sdk";
import { type LlmClient, type LlmCompletion, type LlmRequest, LlmAbortedError } from "../llm.js";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicLlmOptions {
  apiKey: string;
  model?: string;
  /** Thinking depth and token spend. Default "medium". */
  effort?: AnthropicEffort;
  maxTokens?: number;
  /** SDK retries on 429/5xx. Default 2. */
  maxRetries?: number;
  /** For tests: a pre-built client. */
  client?: Anthropic;
}

/**
 * Claude via the Messages API with structured output (`output_config.format`, JSON Schema). Server-side
 * fallback is on ("default"): if a safety classifier declines, the API retries on a fallback model inside
 * the same call; a final refusal is reported as `{ kind: "refused" }` and the service answers from the KB.
 */
export class AnthropicLlm implements LlmClient {
  readonly name: string;
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: AnthropicEffort;
  private readonly maxTokens: number;

  constructor(options: AnthropicLlmOptions) {
    if (!options.client && options.apiKey.trim().length === 0) throw new Error("Anthropic API key is empty");
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.effort = options.effort ?? "medium";
    this.maxTokens = options.maxTokens ?? 16_000;
    this.client =
      options.client ?? new Anthropic({ apiKey: options.apiKey, maxRetries: options.maxRetries ?? 2 });
    this.name = `anthropic:${this.model}`;
  }

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    try {
      const response = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: this.maxTokens,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: request.system,
          messages: [{ role: "user", content: request.user }],
          output_config: {
            effort: this.effort,
            format: { type: "json_schema", schema: request.jsonSchema },
          },
        },
        { signal: request.signal },
      );
      if (response.stop_reason === "refusal") return { kind: "refused" };
      const text = response.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("")
        .trim();
      return { kind: "ok", text };
    } catch (err) {
      if (err instanceof APIUserAbortError || request.signal.aborted) throw new LlmAbortedError();
      throw err;
    }
  }
}
