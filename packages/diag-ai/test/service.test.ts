import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { LlmAbortedError, type LlmClient } from "../src/llm.js";
import { SYSTEM_PROMPT } from "../src/prompt.js";
import { LLM_DRAFT_JSON_SCHEMA } from "../src/schema.js";
import { DiagnosisService } from "../src/service.js";
import { MemoryVectorStore } from "../src/vector-store.js";
import { FakeLlm, adversarialAnswer, goodAnswer, ok, realKb } from "./helpers.js";

async function service(llm?: LlmClient, llmTimeoutMs?: number) {
  const { entries, version } = await realKb();
  return new DiagnosisService({
    kbEntries: entries,
    kbVersion: version,
    ...(llm ? { llm } : {}),
    ...(llmTimeoutMs !== undefined ? { llmTimeoutMs } : {}),
  });
}

describe("DiagnosisService without a model", () => {
  it("answers from the knowledge base", async () => {
    const svc = await service();
    expect(svc.providerName).toBe("none");
    const { diagnosis: d, trace } = await svc.diagnose({ dtcs: [{ code: "p0301" }] });
    expect(d).toMatchObject({
      mode: "kb_static",
      fallback_reason: "no_provider",
      unknown_codes: [],
      confidence: "medium",
    });
    expect(d.sources.map((s) => s.id)).toEqual(["dtc:P0301"]);
    expect(d.causes.length).toBeGreaterThan(0);
    expect(d.causes.every((c) => c.grounded && c.source_ids.includes("dtc:P0301"))).toBe(true);
    expect(d.causes.reduce((s, c) => s + c.probability, 0)).toBeLessThanOrEqual(1);
    expect(d.summary).toContain("P0301");
    expect(trace).toEqual({
      mode: "kb_static",
      fallbackReason: "no_provider",
      codes: 1,
      unknownCodes: 0,
      related: 0,
      llmMs: null,
    });
  });

  it("answers in English when asked", async () => {
    const { diagnosis } = await (await service()).diagnose({ dtcs: [{ code: "P0420" }], locale: "en" });
    expect(diagnosis.summary).toMatch(/^Codes found: P0420 \(Catalyst/);
    expect(diagnosis.sources[0]?.title).toMatch(/^Catalyst/);
  });

  it("uses symptom similarity when there are no codes", async () => {
    const { diagnosis, trace } = await (
      await service()
    ).diagnose({
      symptoms: "Хөдөлгүүр тасалдаж, 1-р цилиндрийн лаа элэгдсэн байх магадлалтай",
    });
    expect(trace.related).toBeGreaterThan(0);
    expect(diagnosis.sources.map((s) => s.code)).toContain("P0301");
    expect(diagnosis.safety.drive_ok).toBe("caution");
    // Guesses from symptoms add up to at most half.
    expect(diagnosis.causes.reduce((s, c) => s + c.probability, 0)).toBeLessThanOrEqual(0.5);
  });

  it("rejects invalid requests with a ZodError", async () => {
    const svc = await service();
    await expect(svc.diagnose({})).rejects.toBeInstanceOf(ZodError);
    await expect(svc.diagnose({ dtcs: [{ code: "X0301" }] })).rejects.toBeInstanceOf(ZodError);
    await expect(svc.diagnose({ symptoms: "   " })).rejects.toBeInstanceOf(ZodError);
    await expect(svc.diagnose({ dtcs: [], symptoms: "x".repeat(1001) })).rejects.toBeInstanceOf(ZodError);
    await expect(
      svc.diagnose({ dtcs: [{ code: "P0301" }], vin: "JTDKB20U093123456" }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("indexes once, even for parallel first calls", async () => {
    const store = new MemoryVectorStore();
    let writes = 0;
    const replaceAll = store.replaceAll.bind(store);
    store.replaceAll = (...args) => {
      writes++;
      return replaceAll(...args);
    };
    const { entries, version } = await realKb();
    const svc = new DiagnosisService({ kbEntries: entries, kbVersion: version, store });
    await Promise.all([svc.diagnose({ symptoms: "чичирнэ" }), svc.diagnose({ symptoms: "утаа" })]);
    await svc.diagnose({ dtcs: [{ code: "P0420" }] });
    expect(writes).toBe(1);
  });
});

describe("DiagnosisService with a model", () => {
  it("sends the fixed prompt and JSON schema and uses a good answer", async () => {
    const llm = new FakeLlm(goodAnswer);
    const { diagnosis: d, trace } = await (
      await service(llm)
    ).diagnose({
      dtcs: [{ code: "P0301", status: "pending" }],
      live_data: [{ name: "RPM", value: 780, unit: "rpm" }],
      vehicle: { make: "Toyota", year: 2012 },
    });
    expect(llm.requests).toHaveLength(1);
    const req = llm.requests[0];
    expect(req?.system).toBe(SYSTEM_PROMPT);
    expect(req?.jsonSchema).toBe(LLM_DRAFT_JSON_SCHEMA);
    const user = JSON.parse(req?.user ?? "{}") as { codes: { code: string; status: string; kb: unknown }[] };
    expect(user.codes[0]).toMatchObject({ code: "P0301", status: "pending" });
    expect(user.codes[0]?.kb).not.toBeNull();
    expect(d.mode).toBe("ai");
    expect(d.fallback_reason).toBeUndefined();
    expect(d.causes[0]).toMatchObject({ source_ids: ["dtc:P0301"], grounded: true });
    expect(d.safety.drive_ok).toBe("caution");
    expect(trace.llmMs).not.toBeNull();
  });

  it("neutralises an adversarial answer", async () => {
    const llm = new FakeLlm(adversarialAnswer);
    const { diagnosis: d } = await (await service(llm)).diagnose({ dtcs: [{ code: "P0093" }] });
    expect(d.mode).toBe("ai");
    expect(d.safety).toMatchObject({ drive_ok: "no", professional_required: true, topics: ["fuel"] });
    const ids = d.safety.warnings.map((w) => w.id);
    expect(ids).toEqual(["do_not_drive", "professional_required", "topic_fuel", "content_removed"]);
    expect(d.summary).toContain("P0093");
    expect(d.checks).toEqual([]);
    expect(d.causes.map((c) => c.text)).toEqual(["Made-up cause", "Another invented cause", "Negative"]);
    expect(d.causes.every((c) => !c.grounded && c.probability <= 0.2 && c.source_ids.length === 0)).toBe(
      true,
    );
    expect(d.confidence).toBe("low");
  });

  it.each([
    [
      "text that is not JSON",
      () => ({ kind: "ok" as const, text: "Sorry, here is my answer:" }),
      "invalid_output",
    ],
    ["JSON of the wrong shape", () => ok({ summary: "x", causes: "none" }), "invalid_output"],
    [
      "extra fields",
      () => ok({ summary: "x", causes: [], checks: [], drive_ok: "yes", safety_notes: [], extra: 1 }),
      "invalid_output",
    ],
    ["a refusal", () => ({ kind: "refused" as const }), "refused"],
  ])("falls back to the KB on %s", async (_name, answer, reason) => {
    const { diagnosis: d, trace } = await (
      await service(new FakeLlm(answer))
    ).diagnose({ dtcs: [{ code: "P0420" }] });
    expect(d).toMatchObject({ mode: "kb_static", fallback_reason: reason });
    expect(trace.fallbackReason).toBe(reason);
    expect(d.causes.length).toBeGreaterThan(0);
  });

  it("falls back on a provider error", async () => {
    const llm: LlmClient = { name: "broken", complete: () => Promise.reject(new Error("503")) };
    const { diagnosis } = await (await service(llm)).diagnose({ dtcs: [{ code: "P0420" }] });
    expect(diagnosis.fallback_reason).toBe("provider_error");
  });

  it("gives up after the time limit", async () => {
    const llm: LlmClient = {
      name: "slow",
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new LlmAbortedError()));
        }),
    };
    const { diagnosis } = await (await service(llm, 20)).diagnose({ dtcs: [{ code: "P0420" }] });
    expect(diagnosis.fallback_reason).toBe("timeout");
  });

  it("never sends the VIN, phone numbers or e-mail addresses to the model", async () => {
    const llm = new FakeLlm(goodAnswer);
    await (
      await service(llm)
    ).diagnose({
      dtcs: [{ code: "P0301" }],
      symptoms: "VIN JTDKB20U093123456, утас 99112233, bat@example.mn. Сул эргэлт дээр чичирнэ.\u0000",
    });
    const user = llm.requests[0]?.user ?? "";
    expect(user).not.toMatch(/JTDKB20U093123456|99112233|bat@example\.mn|\\u0000/);
    expect(user).toContain("чичирнэ");
  });
});
