import { describe, expect, it } from "vitest";
import { matchProfile } from "../src/match.js";

const p = (id: string, vin_wmi: string[], calid_prefix: string[]) => ({
  id,
  match: { vin_wmi, calid_prefix },
});

const profiles = [
  p("toyota-a", ["JTD", "JTN"], ["A1"]),
  p("toyota-b", ["JTD"], ["A1B2"]),
  p("lexus-c", ["JTH"], []),
  p("no-rules", [], []),
];

// Synthetic 17-character VINs (valid charset, not real vehicles).
const VIN_JTD = "JTDKN3DU0A0000001";
const VIN_JTH = "JTHBA1D20A5000002";

describe("matchProfile", () => {
  it("matches by VIN WMI (first 3 characters)", () => {
    const r = matchProfile(profiles, { vin: VIN_JTH });
    expect(r.map((m) => m.profile.id)).toEqual(["lexus-c"]);
    expect(r[0]!.matches).toEqual([{ rule: "vin_wmi", pattern: "JTH" }]);
  });

  it("normalises case and whitespace of the VIN", () => {
    expect(matchProfile(profiles, { vin: ` ${VIN_JTH.toLowerCase()} ` }).map((m) => m.profile.id)).toEqual([
      "lexus-c",
    ]);
  });

  it("ignores a VIN that is not a valid 17-character VIN (e.g. a JDM chassis number)", () => {
    expect(matchProfile(profiles, { vin: "JTH30-1234567" })).toEqual([]);
    expect(matchProfile(profiles, { vin: "JTD" })).toEqual([]);
    expect(matchProfile(profiles, { vin: "JTDKN3DU0A000000I" })).toEqual([]);
    expect(matchProfile(profiles, { vin: null })).toEqual([]);
  });

  it("matches by CALID prefix (case-insensitive, any of several CALIDs)", () => {
    const r = matchProfile(profiles, { calid: ["zz000", "a1xyz"] });
    expect(r.map((m) => m.profile.id)).toEqual(["toyota-a"]);
    expect(r[0]!.matches).toEqual([{ rule: "calid_prefix", pattern: "A1" }]);
  });

  it("prefers both rules, then the longer CALID prefix, then the id", () => {
    const r = matchProfile(profiles, { vin: VIN_JTD, calid: "A1B2C3" });
    expect(r.map((m) => m.profile.id)).toEqual(["toyota-b", "toyota-a"]);
    expect(r[0]!.matches.map((m) => m.rule)).toEqual(["calid_prefix", "vin_wmi"]);
    expect(r[0]!.matches[0]!.pattern).toBe("A1B2");
  });

  it("ranks a CALID-only match above a WMI-only match", () => {
    const r = matchProfile([p("wmi-only", ["JTD"], []), p("calid-only", [], ["A1"])], {
      vin: VIN_JTD,
      calid: "A1",
    });
    expect(r.map((m) => m.profile.id)).toEqual(["calid-only", "wmi-only"]);
  });

  it("returns nothing without input or without a match", () => {
    expect(matchProfile(profiles, {})).toEqual([]);
    expect(matchProfile(profiles, { calid: [] })).toEqual([]);
    expect(matchProfile(profiles, { calid: "  " })).toEqual([]);
    expect(matchProfile(profiles, { vin: "WVWZZZ1KZAW000003" })).toEqual([]);
  });

  it("never puts the VIN into the result (CLAUDE.md rule 6)", () => {
    const r = matchProfile(profiles, { vin: VIN_JTD, calid: "A1B2" });
    expect(r.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r).includes(VIN_JTD)).toBe(false);
    expect(JSON.stringify(r).includes(VIN_JTD.slice(-6))).toBe(false);
  });

  it("returns the caller's profile objects", () => {
    const r = matchProfile(profiles, { vin: VIN_JTH });
    expect(r[0]!.profile).toBe(profiles[2]);
  });
});
