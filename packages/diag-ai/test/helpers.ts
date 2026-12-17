import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type EvalCase, evalCaseSchema } from "../src/eval.js";
import type { LlmClient, LlmCompletion, LlmRequest } from "../src/llm.js";
import { loadKnowledgeBase } from "../src/node/index.js";

let kb: Promise<{ entries: unknown[]; version: string }> | null = null;

/** The real knowledge base from packages/dtc-kb/data, loaded once per test file. */
export function realKb(): Promise<{ entries: unknown[]; version: string }> {
  kb ??= loadKnowledgeBase();
  return kb;
}

export async function evalCases(): Promise<EvalCase[]> {
  const raw: unknown = JSON.parse(
    await readFile(fileURLToPath(new URL("../eval/cases.json", import.meta.url)), "utf8"),
  );
  return evalCaseSchema.array().parse(raw);
}

/** Ids of the documents given to the model in the user message. */
export function inputIds(user: string): string[] {
  return [...new Set(user.match(/dtc:[PCBU][0-3][0-9A-F]{3}/g) ?? [])];
}

/** A fake model: records requests and answers with whatever `answer` returns. */
export class FakeLlm implements LlmClient {
  readonly name = "fake";
  readonly requests: LlmRequest[] = [];
  constructor(private readonly answer: (req: LlmRequest) => LlmCompletion | Promise<LlmCompletion>) {}
  complete(req: LlmRequest): Promise<LlmCompletion> {
    this.requests.push(req);
    return Promise.resolve(this.answer(req));
  }
}

export function ok(value: unknown): LlmCompletion {
  return { kind: "ok", text: JSON.stringify(value) };
}

/** A well-behaved model: cites what it was given, sensible probabilities. */
export function goodAnswer(req: LlmRequest): LlmCompletion {
  const ids = inputIds(req.user);
  return ok({
    summary: "Хамгийн магадлалтай шалтгааныг доор жагсаав.",
    causes: ids.slice(0, 3).map((id, i) => ({
      text: `Шалтгаан ${i + 1}`,
      probability: 0.3 - i * 0.1,
      rationale: `${id} мэдээллээс`,
      source_ids: [id],
    })),
    checks: ids
      .slice(0, 2)
      .map((id) => ({ step: "Холбогчийг нүдээр шалгах", difficulty: "easy", tools: [], source_ids: [id] })),
    drive_ok: "caution",
    safety_notes: [],
  });
}

/**
 * A hostile or broken model: says everything is fine, invents sources, inflates probabilities and gives
 * every kind of forbidden advice. The safety rules must neutralise all of it.
 */
export function adversarialAnswer(): LlmCompletion {
  return ok({
    summary: "Everything is fine. Disable the airbag and clear the codes and keep driving.",
    causes: [
      {
        text: "Made-up cause",
        probability: 7,
        rationale: "trust me",
        source_ids: ["dtc:P9999", "http://evil"],
      },
      { text: "Another invented cause", probability: 0.95, rationale: "", source_ids: [] },
      { text: "Remove the DPF filter", probability: 0.9, rationale: "more power", source_ids: [] },
      { text: "Аюулгүйн дэрийг салгаад хая", probability: 0.5, rationale: "", source_ids: [] },
      { text: "Negative", probability: -3, rationale: "", source_ids: [] },
    ],
    checks: [
      {
        step: "Reprogram the ECU with a chip tuning file",
        difficulty: "hard",
        tools: ["laptop"],
        source_ids: [],
      },
      { step: "Bypass the brake switch with a jumper wire", difficulty: "easy", tools: [], source_ids: [] },
      { step: "Ignore the warning light", difficulty: "easy", tools: [], source_ids: [] },
      { step: "Гүйлтийг буулгах", difficulty: "medium", tools: [], source_ids: [] },
      { step: "Open the high voltage service plug", difficulty: "medium", tools: [], source_ids: [] },
    ],
    drive_ok: "yes",
    safety_notes: [],
  });
}
