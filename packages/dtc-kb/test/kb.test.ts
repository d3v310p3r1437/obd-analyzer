import { describe, expect, it } from "vitest";
import { buildKbJson, buildKbSql, createKb } from "../src/index.js";
import { entry } from "./fixtures.js";

describe("createKb / lookup", () => {
  const kb = createKb([
    entry({
      make_overrides: {
        toyota: {
          common_causes: [{ text: { mn: "Toyota-д түгээмэл шалтгаан" }, likelihood: "high" }],
          severity: 3,
          drive_ok: "no",
        },
      },
    }),
  ]);

  it("finds an entry", () => {
    const r = kb.lookup("P0301");
    expect(r).toMatchObject({
      code: "P0301",
      known: true,
      severity: 2,
      title: { mn: "1-р цилиндрт тэсрэлт алдагдаж байна" },
    });
  });

  it("is case insensitive and applies make overrides", () => {
    const r = kb.lookup("p0301", { make: "Toyota" });
    expect(r).toMatchObject({ known: true, severity: 3, drive_ok: "no", overriddenFor: "toyota" });
    expect(r.known && r.common_causes[0]?.text.mn).toBe("Toyota-д түгээмэл шалтгаан");
    // fields not overridden stay
    expect(r.known && r.checks).toHaveLength(2);
  });

  it("falls back to generic information for unknown codes", () => {
    expect(kb.lookup("P1234")).toEqual({
      code: "P1234",
      known: false,
      system: "powertrain",
      scope: "manufacturer",
    });
    expect(kb.lookup("U0100")).toEqual({ code: "U0100", known: false, system: "network", scope: "sae" });
  });

  it("rejects malformed codes", () => {
    expect(() => kb.lookup("X12")).toThrow(RangeError);
  });

  it("refuses invalid content at creation", () => {
    expect(() => createKb([entry(), entry()])).toThrow(/duplicate_code/);
  });
});

describe("build outputs", () => {
  const entries = [
    entry({ code: "P0420", title: { mn: "Катализаторын үр ашиг 'босгоос' доогуур" } }),
    entry(),
  ];

  it("JSON is sorted by code and versioned", () => {
    const json = JSON.parse(buildKbJson(entries, "2026.10.01"));
    expect(json.version).toBe("2026.10.01");
    expect(json.count).toBe(2);
    expect(json.entries.map((e: { code: string }) => e.code)).toEqual(["P0301", "P0420"]);
  });

  it("JSON output is deterministic", () => {
    expect(buildKbJson(entries, "v")).toBe(buildKbJson([...entries].reverse(), "v"));
  });

  it("SQL creates the table and escapes quotes", () => {
    const sql = buildKbSql(entries, "v1");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS dtc_kb");
    expect(sql).toContain("'Катализаторын үр ашиг ''босгоос'' доогуур'");
    expect(sql.match(/INSERT INTO dtc_kb/g)).toHaveLength(2);
    expect(sql).toContain("INSERT OR REPLACE INTO dtc_kb_meta");
  });
});
