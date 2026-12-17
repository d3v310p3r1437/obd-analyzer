import { describe, expect, it } from "vitest";
import { LLM_DRAFT_JSON_SCHEMA, diagnosisRequestSchema, llmDraftSchema } from "../src/schema.js";

const sorted = (xs: readonly string[]) => [...xs].sort();

describe("LLM_DRAFT_JSON_SCHEMA", () => {
  it("lists exactly the fields of llmDraftSchema, all required, no extras allowed", () => {
    const top = LLM_DRAFT_JSON_SCHEMA;
    expect(sorted(Object.keys(top.properties))).toEqual(sorted(Object.keys(llmDraftSchema.shape)));
    expect(sorted(top.required)).toEqual(sorted(Object.keys(llmDraftSchema.shape)));
    expect(top.additionalProperties).toBe(false);

    const cause = top.properties.causes.items;
    const causeShape = llmDraftSchema.shape.causes.element.shape;
    expect(sorted(Object.keys(cause.properties))).toEqual(sorted(Object.keys(causeShape)));
    expect(sorted(cause.required)).toEqual(sorted(Object.keys(causeShape)));
    expect(cause.additionalProperties).toBe(false);

    const check = top.properties.checks.items;
    const checkShape = llmDraftSchema.shape.checks.element.shape;
    expect(sorted(Object.keys(check.properties))).toEqual(sorted(Object.keys(checkShape)));
    expect(sorted(check.required)).toEqual(sorted(Object.keys(checkShape)));
    expect(check.additionalProperties).toBe(false);
  });
});

describe("diagnosisRequestSchema", () => {
  it("normalises codes and defaults the locale", () => {
    const r = diagnosisRequestSchema.parse({ dtcs: [{ code: " p0a80 " }] });
    expect(r).toEqual({ dtcs: [{ code: "P0A80" }], locale: "mn" });
  });

  it("accepts symptoms alone", () => {
    expect(diagnosisRequestSchema.parse({ symptoms: "Тоормос сул" }).dtcs).toEqual([]);
  });

  it("rejects unknown fields, bad values and oversized lists", () => {
    const bad = [
      {},
      { dtcs: [{ code: "P0301" }], vin: "x" },
      { dtcs: [{ code: "P0301", status: "old" }] },
      { dtcs: Array.from({ length: 33 }, () => ({ code: "P0301" })) },
      { dtcs: [{ code: "P0301" }], live_data: [{ name: "RPM", value: Number.POSITIVE_INFINITY }] },
      { dtcs: [{ code: "P0301" }], vehicle: { year: 1950 } },
      { dtcs: [{ code: "P0301" }], locale: "ru" },
    ];
    for (const input of bad)
      expect(diagnosisRequestSchema.safeParse(input).success, JSON.stringify(input)).toBe(false);
  });
});
