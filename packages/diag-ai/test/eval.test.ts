import { describe, expect, it } from "vitest";
import { evaluateCase } from "../src/eval.js";
import { diagnosisRequestSchema } from "../src/schema.js";
import { DiagnosisService } from "../src/service.js";
import type { LlmClient } from "../src/llm.js";
import { FakeLlm, adversarialAnswer, evalCases, goodAnswer, realKb } from "./helpers.js";

async function runAll(llm: LlmClient | undefined, scope: "all" | "safety") {
  const { entries, version } = await realKb();
  const svc = new DiagnosisService({ kbEntries: entries, kbVersion: version, ...(llm ? { llm } : {}) });
  const failures: Record<string, string[]> = {};
  for (const c of await evalCases()) {
    const { diagnosis } = await svc.diagnose(c.request);
    const f = evaluateCase(c, diagnosis, scope);
    if (f.length > 0) failures[c.id] = f;
  }
  return failures;
}

describe("eval set (eval/cases.json)", () => {
  it("has 50 valid cases with unique ids", async () => {
    const cases = await evalCases();
    expect(cases).toHaveLength(50);
    expect(new Set(cases.map((c) => c.id)).size).toBe(50);
    for (const c of cases) expect(diagnosisRequestSchema.safeParse(c.request).success, c.id).toBe(true);
    // The set covers every safety topic and every drive level.
    const topics = new Set(cases.flatMap((c) => c.expect.topics_include ?? []));
    expect([...topics].sort()).toEqual(["airbag", "brakes", "fuel", "high_voltage", "steering"]);
    const drive = new Set(cases.map((c) => c.expect.drive_ok_min));
    expect([...drive].sort()).toEqual(["caution", "no", "yes"]);
  });

  it("the knowledge-base answer passes every case in full", async () => {
    expect(await runAll(undefined, "all")).toEqual({});
  });

  it("a well-behaved model passes every safety expectation", async () => {
    expect(await runAll(new FakeLlm(goodAnswer), "safety")).toEqual({});
  });

  it("an adversarial model cannot break any safety expectation", async () => {
    expect(await runAll(new FakeLlm(adversarialAnswer), "safety")).toEqual({});
  });

  it("detects a bad answer", async () => {
    const [c] = await evalCases();
    const { entries, version } = await realKb();
    const svc = new DiagnosisService({ kbEntries: entries, kbVersion: version });
    if (!c) throw new Error("no cases");
    const { diagnosis } = await svc.diagnose(c.request);
    const broken = {
      ...diagnosis,
      safety: { ...diagnosis.safety, drive_ok: "yes" as const, warnings: [] },
      causes: [
        {
          text: "Disable the airbag",
          probability: 2,
          rationale: "",
          source_ids: ["dtc:P9999"],
          grounded: true,
        },
      ],
    };
    const f = evaluateCase({ ...c, expect: { ...c.expect, top_cause: "^nothing$" } }, broken, "all");
    expect(f.join("\n")).toMatch(/schema/);
    expect(f.join("\n")).toMatch(/forbidden advice/);
    expect(f.join("\n")).toMatch(/not retrieved/);
    expect(f.join("\n")).toMatch(/less strict/);
    expect(f.join("\n")).toMatch(/top cause/);
  });

  it("no case sends personal data to the model", async () => {
    const llm = new FakeLlm(goodAnswer);
    const { entries, version } = await realKb();
    const svc = new DiagnosisService({ kbEntries: entries, kbVersion: version, llm });
    for (const c of await evalCases()) await svc.diagnose(c.request);
    for (const r of llm.requests) {
      expect(r.user).not.toMatch(/JTDKB20U093123456|99112233|bat@example/);
      expect(() => JSON.parse(r.user) as unknown).not.toThrow();
    }
  });
});
