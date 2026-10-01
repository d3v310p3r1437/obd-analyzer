import { describe, expect, it } from "vitest";
import { dtcEntrySchema, validateEntries } from "../src/index.js";
import { entry } from "./fixtures.js";

describe("dtcEntrySchema", () => {
  it("accepts a valid entry", () => {
    expect(dtcEntrySchema.safeParse(entry()).success).toBe(true);
  });

  it.each([
    ["bad code", { code: "P03" }],
    ["lower-case code", { code: "p0301" }],
    ["severity out of range", { severity: 4 }],
    ["unknown drive_ok", { drive_ok: "maybe" }],
    ["missing mn title", { title: { mn: "", en: "x" } }],
    ["no causes", { common_causes: [] }],
    ["no checks", { checks: [] }],
    ["no sources", { sources: [] }],
    ["unknown field", { extra: 1 }],
    ["bad review status", { review: { status: "approved" } }],
  ])("rejects %s", (_name, override) => {
    expect(dtcEntrySchema.safeParse({ ...entry(), ...override }).success).toBe(false);
  });

  it("accepts make overrides with partial content", () => {
    const e = entry({
      make_overrides: {
        toyota: { common_causes: [{ text: { mn: "VVT-i" }, likelihood: "high" }], severity: 3 },
      },
    });
    expect(dtcEntrySchema.safeParse(e).success).toBe(true);
  });

  it("requires reviewer and date for reviewed entries", () => {
    expect(dtcEntrySchema.safeParse(entry({ review: { status: "reviewed" } })).success).toBe(false);
    expect(
      dtcEntrySchema.safeParse(
        entry({ review: { status: "reviewed", reviewer: "Б. Бат", date: "2026-10-01" } }),
      ).success,
    ).toBe(true);
  });
});

describe("validateEntries (content rules beyond the schema)", () => {
  const issues = (...entries: ReturnType<typeof entry>[]) =>
    validateEntries(entries).map((i) => `${i.code}:${i.rule}`);

  it("passes valid content", () => {
    expect(issues(entry(), entry({ code: "P0420", system: "powertrain" }))).toEqual([]);
  });

  it("finds duplicates", () => {
    expect(issues(entry(), entry())).toEqual(["P0301:duplicate_code"]);
  });

  it("system must match the code letter", () => {
    expect(issues(entry({ system: "body" }))).toEqual(["P0301:system_mismatch"]);
  });

  it("causes must be ordered from most to least likely", () => {
    const e = entry({
      common_causes: [
        { text: { mn: "a" }, likelihood: "low" },
        { text: { mn: "b" }, likelihood: "high" },
      ],
    });
    expect(issues(e)).toEqual(["P0301:causes_order"]);
  });

  it("checks must go from easy to hard", () => {
    const e = entry({
      checks: [
        { step: { mn: "a" }, difficulty: "hard", tools: [] },
        { step: { mn: "b" }, difficulty: "easy", tools: [] },
      ],
    });
    expect(issues(e)).toEqual(["P0301:checks_order"]);
  });

  it("severity 3 cannot be drive_ok: yes", () => {
    expect(issues(entry({ severity: 3, drive_ok: "yes" }))).toEqual(["P0301:critical_drive_ok"]);
  });

  it("safety-critical topics require the professional-mechanic flag", () => {
    expect(issues(entry({ code: "C0035", system: "chassis", safety_topic: "brakes" }))).toEqual([
      "C0035:professional_required",
    ]);
    expect(
      issues(
        entry({ code: "C0035", system: "chassis", safety_topic: "brakes", professional_required: true }),
      ),
    ).toEqual([]);
  });

  it("validates make overrides too", () => {
    const e = entry({ make_overrides: { toyota: { severity: 3, drive_ok: "yes" } } });
    expect(issues(e)).toEqual(["P0301:critical_drive_ok"]);
  });

  it("reports schema errors with the code", () => {
    const bad = { ...entry(), severity: 9 };
    expect(issues(bad as ReturnType<typeof entry>)).toEqual(["P0301:schema"]);
  });
});
