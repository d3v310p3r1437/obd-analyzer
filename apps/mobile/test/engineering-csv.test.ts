import { describe, expect, it } from "vitest";
import { buildCsv, csvCell, seriesToSamples, type CsvColumnInfo } from "../src/engineering/csv";
import type { RecordedSample } from "../src/live/live-store";

const info = (pid: number, field: string): CsvColumnInfo => {
  const names: Record<number, string> = { 0x0c: "Engine speed", 0x0d: "Vehicle speed", 0x05: "Coolant" };
  const units: Record<number, string> = { 0x0c: "rpm", 0x0d: "km/h", 0x05: "°C" };
  return { name: names[pid] ?? `PID ${pid}`, unit: field === "value" ? (units[pid] ?? "") : "V" };
};

const s = (t: number, pid: number, value: number, field = "value", ecu = "7E8"): RecordedSample => ({
  t,
  ecu,
  pid,
  field,
  value,
});

describe("csvCell (RFC 4180 + formula injection guard)", () => {
  it("leaves plain text alone and quotes separators, quotes and line breaks", () => {
    expect(csvCell("abc")).toBe("abc");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("cr\rx")).toBe('"cr\rx"');
  });

  it("prefixes text cells that a spreadsheet would run as a formula", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tx")).toBe("'\tx");
    expect(csvCell("\rx")).toBe('"\'\rx"');
    expect(csvCell('=1,"2"')).toBe('"\'=1,""2"""');
  });

  it("writes numbers as numbers (negative values are not prefixed); non-finite as empty", () => {
    expect(csvCell(-40)).toBe("-40");
    expect(csvCell(12.5)).toBe("12.5");
    expect(csvCell(0)).toBe("0");
    expect(csvCell(Number.NaN)).toBe("");
    expect(csvCell(Number.POSITIVE_INFINITY)).toBe("");
    expect(csvCell(null)).toBe("");
  });
});

describe("buildCsv", () => {
  it("writes a header with ECU, PID id, name and unit, one row per timestamp, CRLF line ends", () => {
    const csv = buildCsv(
      [s(1_700_000_000_100, 0x0c, 750), s(1_700_000_000_100, 0x0d, 0), s(1_700_000_000_600, 0x0c, 800.25)],
      { startedAt: 1_700_000_000_000, describe: info, bom: false },
    );
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("time_iso,elapsed_ms,7E8 0C Engine speed [rpm],7E8 0D Vehicle speed [km/h]");
    expect(lines[1]).toBe("2023-11-14T22:13:20.100Z,100,750,0");
    expect(lines[2]).toBe("2023-11-14T22:13:20.600Z,600,800.25,");
    expect(lines[3]).toBe("");
    expect(lines).toHaveLength(4);
  });

  it("sorts columns by ECU, PID, field and rows by time; shows non-default fields", () => {
    const csv = buildCsv([s(20, 0x14, 0.45, "voltage"), s(10, 0x0c, 700), s(10, 0x05, 90, "value", "7E9")], {
      describe: info,
      bom: false,
    });
    const [header, r1, r2] = csv.split("\r\n");
    expect(header).toBe(
      "time_iso,elapsed_ms,7E8 0C Engine speed [rpm],7E8 14 PID 20 voltage [V],7E9 05 Coolant [°C]",
    );
    expect(r1).toBe("1970-01-01T00:00:00.010Z,0,700,,90");
    expect(r2).toBe("1970-01-01T00:00:00.020Z,10,,0.45,");
  });

  it("guards header cells built from names (formula injection, quotes, commas)", () => {
    const csv = buildCsv([s(0, 0x0c, 1)], {
      describe: () => ({ name: '=cmd|"/c calc"!A1, x', unit: "" }),
      bom: false,
    });
    const header = csv.split("\r\n")[0];
    // The cell does not start with "=" (it starts with the ECU id), and is quoted because of "," and '"'.
    expect(header).toBe('time_iso,elapsed_ms,"7E8 0C =cmd|""/c calc""!A1, x"');
    const guarded = buildCsv([s(0, 0x0c, 1, "value", "=1+1")], { describe: info, bom: false });
    expect(guarded.split("\r\n")[0]).toBe("time_iso,elapsed_ms,'=1+1 0C Engine speed [rpm]");
  });

  it("returns only the header for an empty recording", () => {
    expect(buildCsv([], { describe: info, bom: false })).toBe("time_iso,elapsed_ms\r\n");
  });

  it("adds a UTF-8 byte order mark by default (Excel reads Cyrillic names correctly)", () => {
    const csv = buildCsv([], { describe: info });
    expect(csv.startsWith("﻿time_iso")).toBe(true);
  });

  it("uses the first sample as time zero without startedAt; skips non-finite times", () => {
    const csv = buildCsv([s(5000, 0x0c, 1), s(Number.NaN, 0x0c, 2), s(5250, 0x0c, 3)], {
      describe: info,
      bom: false,
    });
    expect(
      csv
        .split("\r\n")
        .slice(1, 3)
        .map((l) => l.split(",")[1]),
    ).toEqual(["0", "250"]);
    expect(csv.split("\r\n")).toHaveLength(4);
  });

  it("never contains a VIN: the input has no vehicle fields at all", () => {
    const csv = buildCsv([s(0, 0x0c, 1)], { describe: info, bom: false });
    expect(csv).not.toMatch(/[A-HJ-NPR-Z0-9]{17}/);
  });
});

describe("seriesToSamples", () => {
  it("turns the live ring buffers into samples", () => {
    expect(
      seriesToSamples({
        "7E8:12:value": { t: [1, 2], v: [700, 710], unit: "rpm" },
        "7E9:20:voltage": { t: [3], v: [0.5], unit: "V" },
        broken: { t: [1], v: [1], unit: "" },
      }),
    ).toEqual([
      { t: 1, ecu: "7E8", pid: 12, field: "value", value: 700 },
      { t: 2, ecu: "7E8", pid: 12, field: "value", value: 710 },
      { t: 3, ecu: "7E9", pid: 20, field: "voltage", value: 0.5 },
    ]);
  });
});
