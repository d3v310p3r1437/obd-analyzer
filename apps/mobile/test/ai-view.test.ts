import type { Diagnosis } from "@obda/diag-ai";
import { describe, expect, it } from "vitest";
import type { DiagnosisOutcome } from "../src/ai/clients";
import { APP_DISCLAIMER_KEY, buildDiagnosisView } from "../src/ai/view-model";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import { offlineClient, validDiagnosis } from "./ai-fixtures";

function lookup(res: object, key: string): unknown {
  return key.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], res);
}

function expectKey(key: string) {
  for (const res of [mn, en]) expect(typeof lookup(res, key), key).toBe("string");
}

const outcome = (diagnosis: Diagnosis, over: Partial<DiagnosisOutcome> = {}): DiagnosisOutcome => ({
  diagnosis,
  source: "offline",
  remoteError: null,
  ...over,
});

describe("buildDiagnosisView", () => {
  it("sorts causes by probability and shows whole percents", async () => {
    const d = await validDiagnosis();
    const shuffled: Diagnosis = {
      ...d,
      causes: [
        { text: "b", probability: 0.104, rationale: "", source_ids: [], grounded: false },
        { text: "a", probability: 0.655, rationale: "r", source_ids: ["dtc:P0301"], grounded: true },
      ],
    };
    const v = buildDiagnosisView(outcome(shuffled), ["P0301"]);
    expect(v.causes).toEqual([
      { text: "a", percent: 66, rationale: "r", grounded: true },
      { text: "b", percent: 10, rationale: "", grounded: false },
    ]);
  });

  it("shows the professional banner for safety topics from the answer", async () => {
    const d = await offlineClient().diagnose({ dtcs: [{ code: "C0035" }], locale: "mn" });
    const v = buildDiagnosisView(outcome(d), ["C0035"]);
    expect(v.professional.required).toBe(true);
    expect(v.professional.topics).toEqual(["brakes", "steering"]);
    expect(v.driveOk).toBe("no");
    expect(v.warnings.map((w) => w.id)).toContain("professional_required");
  });

  it("keeps the banner even if a server answer leaves the safety fields empty", async () => {
    const d = await validDiagnosis();
    const careless: Diagnosis = {
      ...d,
      safety: { professional_required: false, topics: [], drive_ok: "yes", warnings: [] },
    };
    for (const [code, topic] of [
      ["C0035", "brakes"],
      ["B0001", "airbag"],
      ["P0A80", "high_voltage"],
    ] as const) {
      const v = buildDiagnosisView(outcome(careless, { source: "remote" }), ["P0301", code]);
      expect(v.professional.required, code).toBe(true);
      expect(v.professional.topics, code).toContain(topic);
    }
    const fuel = buildDiagnosisView(
      outcome({ ...careless, safety: { ...careless.safety, topics: ["fuel"] } }),
      ["P0301"],
    );
    expect(fuel.professional).toEqual({ required: true, topics: ["fuel"] });
    const proCheck = buildDiagnosisView(
      outcome({
        ...careless,
        checks: [{ step: "x", difficulty: "hard", tools: [], professional_only: true, source_ids: [] }],
      }),
      ["P0301"],
    );
    expect(proCheck.professional.required).toBe(true);
  });

  it("no banner for an ordinary engine code", async () => {
    const v = buildDiagnosisView(outcome(await validDiagnosis("P0171")), ["P0171"]);
    expect(v.professional).toEqual({ required: false, topics: [] });
  });

  it("says where the answer came from", async () => {
    const d = await validDiagnosis();
    expect(buildDiagnosisView(outcome(d), ["P0301"]).noticeKey).toBe("ai.notice.offline");
    expect(buildDiagnosisView(outcome(d, { remoteError: "network" }), ["P0301"]).noticeKey).toBe(
      "ai.notice.remoteFailed.network",
    );
    const ai: Diagnosis = { ...d, mode: "ai" };
    delete ai.fallback_reason;
    expect(buildDiagnosisView(outcome(ai, { source: "remote" }), ["P0301"]).noticeKey).toBeNull();
    expect(
      buildDiagnosisView(outcome({ ...d, fallback_reason: "timeout" }, { source: "remote" }), ["P0301"])
        .noticeKey,
    ).toBe("ai.notice.serverFallback.timeout");
  });

  it("carries sources, unknown codes and the disclaimer", async () => {
    const d = await offlineClient().diagnose({ dtcs: [{ code: "P0301" }, { code: "P1234" }], locale: "mn" });
    const v = buildDiagnosisView(outcome(d), ["P0301", "P1234"]);
    expect(v.sources).toEqual([{ id: "dtc:P0301", code: "P0301", title: "P0301 гарчиг", draft: true }]);
    expect(v.unknownCodes).toEqual(["P1234"]);
    expect(v.disclaimer).toBe(d.disclaimer);
  });
});

describe("i18n keys used by the AI screen", () => {
  it("exist in mn and en", () => {
    expectKey(APP_DISCLAIMER_KEY);
    expectKey("dtc.aiExplain");
    for (const k of ["offline"]) expectKey(`ai.notice.${k}`);
    for (const k of [
      "unauthorized",
      "rate_limited",
      "bad_request",
      "server",
      "network",
      "timeout",
      "invalid_response",
    ]) {
      expectKey(`ai.notice.remoteFailed.${k}`);
    }
    for (const k of ["no_provider", "provider_error", "timeout", "invalid_output", "refused"]) {
      expectKey(`ai.notice.serverFallback.${k}`);
    }
    for (const k of ["brakes", "airbag", "high_voltage", "fuel", "steering"]) expectKey(`ai.topics.${k}`);
    for (const k of ["ai", "kb_static"]) expectKey(`ai.mode.${k}`);
    for (const k of ["low", "medium", "high"]) expectKey(`ai.confidence.${k}`);
    for (const k of ["invalid_code", "invalid_request", "failed"]) expectKey(`ai.error.${k}`);
    expectKey("ai.professional.title");
    expectKey("ai.professional.text");
  });

  it("the Mongolian disclaimer says it does not replace a mechanic", () => {
    expect(mn.ai.disclaimer).toMatch(/засварчн/);
    expect(mn.ai.disclaimer).toMatch(/орлохгүй/);
    expect(mn.ai.professional.title).toBe("Мэргэжлийн засварчинд хандах");
  });
});
