/**
 * Port for the language model. Implementations: `AnthropicLlm` (`@obda/diag-ai/anthropic`, needs an API
 * key) and test fakes. Without one, the service answers from the knowledge base alone.
 */
export interface LlmClient {
  /** Short provider/model label for logs, e.g. "anthropic:claude-opus-5-5". */
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmCompletion>;
}

export interface LlmRequest {
  system: string;
  /** One user message: the request and retrieved knowledge as JSON. */
  user: string;
  /** JSON Schema the answer must follow (structured output). */
  jsonSchema: Record<string, unknown>;
  signal: AbortSignal;
}

export type LlmCompletion =
  /** `text` is the model's JSON answer, not yet parsed or validated. */
  | { kind: "ok"; text: string }
  /** The provider declined to answer (safety classifier, policy). */
  | { kind: "refused" };

/** Thrown by an `LlmClient` when the request was aborted (timeout). */
export class LlmAbortedError extends Error {
  constructor() {
    super("LLM request aborted");
    this.name = "LlmAbortedError";
  }
}
