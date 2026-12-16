import { describe, expect, it } from "vitest";
import {
  DEFAULT_ODOMETER_THRESHOLDS,
  checkOdometerConsistency,
  type OdometerReading,
} from "../../src/index.js";

const pid = (ecu: string, km: number): OdometerReading => ({ source: "obd_pid_a6", ecu, km, verified: true });
const profile = (ecu: string, km: number, verified = false): OdometerReading => ({
  source: "profile:odometer_cluster",
  ecu,
  km,
  verified,
});

describe("checkOdometerConsistency", () => {
  it("no readings -> no_data", () => {
    const r = checkOdometerConsistency([]);
    expect(r).toMatchObject({ status: "no_data", minKm: null, spreadKm: null, heuristic: true });
  });

  it("one reading -> single_source (nothing to compare)", () => {
    expect(checkOdometerConsistency([pid("7E8", 120_000)]).status).toBe("single_source");
  });

  it("readings within the absolute tolerance are consistent", () => {
    const r = checkOdometerConsistency([pid("7E8", 1000), pid("7E9", 1040)]);
    expect(r).toMatchObject({
      status: "consistent",
      minKm: 1000,
      maxKm: 1040,
      spreadKm: 40,
      toleranceKm: 50,
    });
  });

  it("uses the relative tolerance for high mileage", () => {
    // 1 % of 200 000 = 2 000 km
    const ok = checkOdometerConsistency([pid("7E8", 198_500), pid("7E9", 200_000)]);
    expect(ok.status).toBe("consistent");
    expect(ok.toleranceKm).toBe(2000);
    const bad = checkOdometerConsistency([pid("7E8", 150_000), pid("7E9", 200_000)]);
    expect(bad).toMatchObject({ status: "mismatch", spreadKm: 50_000 });
  });

  it("a spread exactly at the tolerance is still consistent", () => {
    expect(checkOdometerConsistency([pid("7E8", 1000), pid("7E9", 1050)]).status).toBe("consistent");
    expect(checkOdometerConsistency([pid("7E8", 1000), pid("7E9", 1050.1)]).status).toBe("mismatch");
  });

  it("drops zero, negative, non-finite and implausible readings", () => {
    const r = checkOdometerConsistency([
      pid("7E8", 85_000),
      pid("7E9", 0),
      profile("7C0", -5),
      profile("7B0", Number.NaN),
      profile("7A0", 9_999_999),
    ]);
    expect(r.status).toBe("single_source");
    expect(r.readings.map((x) => x.ecu)).toEqual(["7E8"]);
    expect(r.invalid.map((x) => x.ecu)).toEqual(["7E9", "7C0", "7B0", "7A0"]);
  });

  it("flags when an unverified profile signal takes part", () => {
    const r = checkOdometerConsistency([pid("7E8", 80_000), profile("7C0", 140_000)]);
    expect(r).toMatchObject({ status: "mismatch", usesUnverified: true });
    expect(checkOdometerConsistency([pid("7E8", 80_000), profile("7C0", 80_010, true)]).usesUnverified).toBe(
      false,
    );
  });

  it("sorts readings by ECU then source and accepts threshold overrides", () => {
    const r = checkOdometerConsistency([profile("7E8", 1000, true), pid("7E8", 1100), pid("7C0", 1000)], {
      toleranceKm: 200,
    });
    expect(r.readings.map((x) => `${x.ecu}/${x.source}`)).toEqual([
      "7C0/obd_pid_a6",
      "7E8/obd_pid_a6",
      "7E8/profile:odometer_cluster",
    ]);
    expect(r.status).toBe("consistent");
    expect(DEFAULT_ODOMETER_THRESHOLDS.toleranceKm).toBe(50);
  });
});
