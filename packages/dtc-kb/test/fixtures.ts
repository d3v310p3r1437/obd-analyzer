import type { DtcEntryInput } from "../src/index.js";

/** A minimal valid entry; tests override fields as needed. */
export function entry(overrides: Partial<DtcEntryInput> = {}): DtcEntryInput {
  return {
    code: "P0301",
    system: "powertrain",
    title: { mn: "1-р цилиндрт тэсрэлт алдагдаж байна", en: "Cylinder 1 misfire detected" },
    description: { mn: "Тайлбар." },
    severity: 2,
    drive_ok: "caution",
    common_causes: [
      { text: { mn: "Лаа элэгдсэн" }, likelihood: "high" },
      { text: { mn: "Асаалтын ороомог гэмтсэн" }, likelihood: "medium" },
    ],
    checks: [
      { step: { mn: "Лааг шалгах" }, difficulty: "easy", tools: ["лааны түлхүүр"] },
      { step: { mn: "Компрессийг хэмжих" }, difficulty: "hard", tools: ["компрессометр"] },
    ],
    sources: [{ title: "SAE J2012 (кодын нэршил)" }],
    review: { status: "draft" },
    ...overrides,
  };
}
