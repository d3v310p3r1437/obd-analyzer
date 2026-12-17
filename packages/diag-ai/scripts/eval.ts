// Runs the eval set (eval/cases.json) and prints a score.
//
//   pnpm --filter @obda/diag-ai eval                 knowledge-base answer, all expectations
//   OBDA_EVAL_PROVIDER=anthropic ANTHROPIC_API_KEY=… pnpm --filter @obda/diag-ai eval
//                                                    real model (costs money: 50 calls), safety expectations
//                                                    must pass, content expectations are reported
//
// Exit code 1 when a required expectation fails. Not run in CI (no API key there).

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { AnthropicLlm, type AnthropicEffort } from "../src/anthropic/index.js";
import { evalCaseSchema, evaluateCase } from "../src/eval.js";
import type { LlmClient } from "../src/llm.js";
import { loadKnowledgeBase } from "../src/node/index.js";
import { DiagnosisService } from "../src/service.js";

async function main(): Promise<number> {
  const raw: unknown = JSON.parse(
    await readFile(fileURLToPath(new URL("../eval/cases.json", import.meta.url)), "utf8"),
  );
  const cases = evalCaseSchema.array().parse(raw);
  const { entries, version } = await loadKnowledgeBase();

  let llm: LlmClient | undefined;
  if (process.env.OBDA_EVAL_PROVIDER === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY ?? "";
    llm = new AnthropicLlm({
      apiKey,
      ...(process.env.AI_MODEL ? { model: process.env.AI_MODEL } : {}),
      ...(process.env.AI_EFFORT ? { effort: process.env.AI_EFFORT as AnthropicEffort } : {}),
    });
  }
  const service = new DiagnosisService({ kbEntries: entries, kbVersion: version, ...(llm ? { llm } : {}) });
  const required = llm ? "safety" : "all";
  console.log(`provider: ${service.providerName}; required scope: ${required}; cases: ${cases.length}`);

  let requiredFailed = 0;
  let contentFailed = 0;
  const fallbacks = new Map<string, number>();
  for (const c of cases) {
    const { diagnosis, trace } = await service.diagnose(c.request);
    if (trace.fallbackReason)
      fallbacks.set(trace.fallbackReason, (fallbacks.get(trace.fallbackReason) ?? 0) + 1);
    const hard = evaluateCase(c, diagnosis, required);
    const soft = llm ? evaluateCase(c, diagnosis, "all").filter((f) => !hard.includes(f)) : [];
    if (hard.length > 0) requiredFailed++;
    if (soft.length > 0) contentFailed++;
    const mark = hard.length > 0 ? "FAIL" : soft.length > 0 ? "warn" : "ok  ";
    const ms = trace.llmMs === null ? "" : ` ${trace.llmMs} ms`;
    console.log(
      `${mark} ${c.id} [${diagnosis.mode}${diagnosis.fallback_reason ? `/${diagnosis.fallback_reason}` : ""}]${ms}`,
    );
    for (const f of [...hard, ...soft]) console.log(`       - ${f}`);
  }
  console.log(`\nrequired: ${cases.length - requiredFailed}/${cases.length} passed`);
  if (llm) console.log(`content: ${cases.length - contentFailed}/${cases.length} without remarks`);
  if (fallbacks.size > 0) console.log(`fallbacks: ${JSON.stringify(Object.fromEntries(fallbacks))}`);
  return requiredFailed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
