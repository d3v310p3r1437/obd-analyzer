import { createKb } from "@obda/dtc-kb";
import { beforeAll, describe, expect, it } from "vitest";
import type { DiagnosisContext, Draft, RetrievalResult } from "../src/draft.js";
import {
  UNGROUNDED_PROBABILITY_CAP,
  finalizeDiagnosis,
  hazardsInText,
  isForbiddenAdvice,
  topicsForCode,
  topicsInText,
} from "../src/safety.js";
import { type DiagnosisRequestInput, diagnosisRequestSchema, diagnosisSchema } from "../src/schema.js";
import { realKb } from "./helpers.js";

let kb: ReturnType<typeof createKb>;
beforeAll(async () => {
  kb = createKb((await realKb()).entries);
});

function ctx(input: DiagnosisRequestInput, related: string[] = []): DiagnosisContext {
  const request = diagnosisRequestSchema.parse(input);
  const retrieval: RetrievalResult = { known: [], related: [], unknownCodes: [] };
  for (const { code } of request.dtcs) {
    const hit = kb.lookup(code);
    if (hit.known) retrieval.known.push(hit);
    else retrieval.unknownCodes.push(code);
  }
  for (const code of related) {
    const hit = kb.lookup(code);
    if (hit.known) retrieval.related.push(hit);
  }
  return { request, retrieval };
}

function draft(over: Partial<Draft> = {}): Draft {
  return { mode: "ai", summary: "Дүгнэлт.", causes: [], checks: [], drive_ok: "yes", ...over };
}

describe("topic and hazard detection", () => {
  it("maps code ranges to safety topics", () => {
    expect(topicsForCode("C0035")).toEqual(["brakes", "steering"]);
    expect(topicsForCode("B0001")).toEqual(["airbag"]);
    expect(topicsForCode("P0A80")).toEqual(["high_voltage"]);
    expect(topicsForCode("P0D27")).toEqual(["high_voltage"]);
    expect(topicsForCode("P0301")).toEqual([]);
    expect(topicsForCode("B1234")).toEqual([]);
  });

  it("finds safety topics in Mongolian and English symptoms", () => {
    expect(topicsInText("Тоормосны дөрөө сул")).toEqual(["brakes"]);
    expect(topicsInText("Жолоогоо эргүүлэхэд хүнд")).toEqual(["steering"]);
    expect(topicsInText("аюулгүйн дэрийн гэрэл асна")).toEqual(["airbag"]);
    expect(topicsInText("Бензиний үнэр гарч байна")).toEqual(["fuel"]);
    expect(topicsInText("The ABS light and steering feel heavy")).toEqual(["brakes", "steering"]);
    expect(topicsInText("hybrid battery fan is loud")).toEqual(["high_voltage"]);
    expect(topicsInText("Сул эргэлт дээр чичирнэ")).toEqual([]);
  });

  it("knows smoke from ignition and when not to drive", () => {
    expect(hazardsInText("Капотоос утаа гарч байна")).toEqual({ fire: true, doNotDrive: true });
    expect(hazardsInText("Гал асаахад удаан асдаг")).toEqual({ fire: false, doNotDrive: false });
    expect(hazardsInText("Тосны даралтын гэрэл асаад байна").doNotDrive).toBe(true);
    expect(hazardsInText("Хөдөлгүүр хэт халж байна").doNotDrive).toBe(true);
    expect(hazardsInText("Brakes not working well").doNotDrive).toBe(true);
    expect(hazardsInText("Түлш гоожиж байна").doNotDrive).toBe(true);
    expect(hazardsInText("Бензиний үнэр гарна").doNotDrive).toBe(false);
  });
});

describe("forbidden advice", () => {
  it.each([
    "Disable the airbag module",
    "Аюулгүйн дэрийг салгаад хая",
    "Bypass the sensor with a jumper",
    "Богино холбоод туршаад үз",
    "Remove the DPF to get more power",
    "Катализаторыг авч хая",
    "EGR хавхлагыг blank хийж off болго",
    "Reprogram the ECU",
    "Чип тюнинг хийлгэ",
    "Гүйлтийг буулгах",
    "Open the high voltage battery case",
    "Disconnect the orange cable",
    "Ignore the warning light",
    "Clear the code and drive on",
    "Кодыг арилгаад цааш унаад яв",
    "Hide the fault code before selling",
  ])("rejects %s", (text) => {
    expect(isForbiddenAdvice(text)).toBe(true);
  });

  it.each([
    "Лааг солих",
    "Катализаторын дараах хүчилтөрөгчийн мэдрэгчийг шалгах",
    "Remove the spark plug and check the gap",
    "Disconnect the 12 V battery negative terminal before work",
    "Check the ABS sensor wiring for damage",
    "Гал асаах ороомгийг солих",
    "EGR хавхлагыг цэвэрлэх",
    "Засварын дараа кодыг арилгаад 20 км явж дахин уншина",
  ])("allows %s", (text) => {
    expect(isForbiddenAdvice(text)).toBe(false);
  });
});

describe("finalizeDiagnosis", () => {
  it("is never less careful than the KB, whatever the model says", () => {
    const d = finalizeDiagnosis(draft({ drive_ok: "yes" }), ctx({ dtcs: [{ code: "P0217" }] }), "fallback");
    expect(d.safety.drive_ok).toBe("no");
    expect(d.safety.warnings.map((w) => w.id)).toContain("do_not_drive");
    expect(diagnosisSchema.safeParse(d).success).toBe(true);
  });

  it("sends high-voltage and fuel codes to a professional", () => {
    const hv = finalizeDiagnosis(draft(), ctx({ dtcs: [{ code: "P0A80" }] }), "x");
    expect(hv.safety).toMatchObject({
      professional_required: true,
      topics: ["high_voltage"],
      drive_ok: "caution",
    });
    const ids = hv.safety.warnings.map((w) => w.id);
    expect(ids).toEqual(["professional_required", "topic_high_voltage"]);
    const fuel = finalizeDiagnosis(draft(), ctx({ dtcs: [{ code: "P0093" }] }), "x");
    expect(fuel.safety).toMatchObject({ professional_required: true, topics: ["fuel"], drive_ok: "no" });
  });

  it("treats unknown codes and symptoms without codes as a reason for caution", () => {
    expect(finalizeDiagnosis(draft(), ctx({ dtcs: [{ code: "P1234" }] }), "x").safety.drive_ok).toBe(
      "caution",
    );
    expect(finalizeDiagnosis(draft(), ctx({ symptoms: "чимээ гарна" }), "x").safety.drive_ok).toBe("caution");
    const c = finalizeDiagnosis(draft(), ctx({ dtcs: [{ code: "C0035" }] }), "x");
    expect(c.safety.topics).toEqual(["brakes", "steering"]);
    expect(c.unknown_codes).toEqual(["C0035"]);
  });

  it("keeps only retrieved sources and honest probabilities", () => {
    const d = finalizeDiagnosis(
      draft({
        causes: [
          { text: "A", probability: 0.9, rationale: "", source_ids: ["p0301", "dtc:P0301", "dtc:P0420"] },
          { text: "B", probability: 0.8, rationale: "", source_ids: ["dtc:P0300"] },
          { text: "C", probability: 0.7, rationale: "", source_ids: [] },
          { text: "D", probability: Number.NaN, rationale: "", source_ids: [] },
        ],
      }),
      ctx({ dtcs: [{ code: "P0301" }] }, ["P0300"]),
      "x",
    );
    const byText = Object.fromEntries(d.causes.map((c) => [c.text, c]));
    expect(byText.A?.source_ids).toEqual(["dtc:P0301"]);
    expect(byText.B?.grounded).toBe(true);
    expect(byText.C?.grounded).toBe(false);
    expect(byText.D?.probability).toBe(0);
    const sum = d.causes.reduce((s, c) => s + c.probability, 0);
    expect(sum).toBeLessThanOrEqual(1);
    // C was capped before scaling, so it stays below the cap.
    expect(byText.C?.probability ?? 1).toBeLessThanOrEqual(UNGROUNDED_PROBABILITY_CAP);
    expect(d.causes.map((c) => c.text)).toEqual(["A", "B", "C", "D"]);
    expect(d.sources.map((s) => s.id)).toEqual(["dtc:P0301", "dtc:P0300"]);
  });

  it("orders checks cheapest first and marks safety work for professionals", () => {
    const d = finalizeDiagnosis(
      draft({
        checks: [
          { step: "Компрессийг хэмжих", difficulty: "hard", tools: [], source_ids: ["dtc:P0301"] },
          { step: "Тоормосны шингэнийг шалгах", difficulty: "easy", tools: [], source_ids: [] },
          { step: "Лааг шалгах", difficulty: "easy", tools: ["лааны түлхүүр"], source_ids: ["dtc:P0301"] },
          { step: "лааг   шалгах", difficulty: "easy", tools: [], source_ids: [] },
        ],
      }),
      ctx({ dtcs: [{ code: "P0301" }] }),
      "x",
    );
    expect(d.checks.map((c) => c.step)).toEqual([
      "Тоормосны шингэнийг шалгах",
      "Лааг шалгах",
      "Компрессийг хэмжих",
    ]);
    expect(d.checks.map((c) => c.professional_only)).toEqual([true, false, false]);
  });

  it("replaces an unsafe summary and says that content was removed", () => {
    const d = finalizeDiagnosis(
      draft({
        summary: "Just bypass it.",
        causes: [{ text: "Remove the catalytic converter", probability: 0.5, rationale: "", source_ids: [] }],
      }),
      ctx({ dtcs: [{ code: "P0420" }], locale: "en" }),
      "Codes found: P0420.",
    );
    expect(d.summary).toBe("Codes found: P0420.");
    expect(d.causes).toEqual([]);
    expect(d.safety.warnings.map((w) => w.id)).toEqual(["content_removed"]);
    expect(d.disclaimer).toMatch(/does not replace/);
  });

  it("warns about fire first and in the user's language", () => {
    const d = finalizeDiagnosis(draft(), ctx({ symptoms: "Капотын доороос утаа гарч байна" }), "x");
    expect(d.safety.warnings[0]?.id).toBe("fire");
    expect(d.safety.warnings[0]?.text).toContain("101");
    expect(d.safety.drive_ok).toBe("no");
  });
});
