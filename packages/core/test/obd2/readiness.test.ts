import { describe, expect, it } from "vitest";
import { hexToBytes } from "../../src/bytes/index.js";
import { assessRecentClear, decodeReadiness, summarizeReadiness } from "../../src/obd2/index.js";

const monitors = (h: string, source: "since_clear" | "this_cycle" = "since_clear") =>
  Object.fromEntries(
    decodeReadiness(hexToBytes(h), source).monitors.map((m) => [m.key, [m.supported, m.complete]]),
  );

describe("decodeReadiness (PID 01 / 41)", () => {
  it("spark ignition, everything complete", () => {
    const r = decodeReadiness(hexToBytes("00 07 65 00"), "since_clear");
    expect(r).toMatchObject({ source: "since_clear", mil: false, dtcCount: 0, ignition: "spark" });
    expect(monitors("00 07 65 00")).toEqual({
      misfire: [true, true],
      fuel_system: [true, true],
      components: [true, true],
      catalyst: [true, true],
      heated_catalyst: [false, null],
      evap_system: [true, true],
      secondary_air: [false, null],
      gpf_or_ac: [false, null],
      o2_sensor: [true, true],
      o2_heater: [true, true],
      egr_vvt: [false, null],
    });
  });

  it("incomplete bits", () => {
    const m = monitors("83 07 65 25");
    expect(m["catalyst"]).toEqual([true, false]);
    expect(m["evap_system"]).toEqual([true, false]);
    expect(m["o2_sensor"]).toEqual([true, false]);
    expect(m["o2_heater"]).toEqual([true, true]);
    const r = decodeReadiness(hexToBytes("83 07 65 25"), "since_clear");
    expect(r).toMatchObject({ mil: true, dtcCount: 3 });
  });

  it("common monitor incomplete bits (B4-B6)", () => {
    const m = monitors("00 37 00 00");
    expect(m["misfire"]).toEqual([true, false]);
    expect(m["fuel_system"]).toEqual([true, false]);
    expect(m["components"]).toEqual([true, true]);
  });

  it("compression ignition uses the diesel monitor set", () => {
    expect(monitors("00 0F E9 A1")).toEqual({
      misfire: [true, true],
      fuel_system: [true, true],
      components: [true, true],
      nmhc_catalyst: [true, false],
      nox_scr: [false, null],
      boost_pressure: [true, true],
      exhaust_gas_sensor: [true, false],
      pm_filter: [true, true],
      egr_vvt: [true, false],
    });
    expect(decodeReadiness(hexToBytes("00 0F E9 A1"), "since_clear").ignition).toBe("compression");
  });

  it("PID 41 has no MIL/DTC count (byte A is reserved)", () => {
    const r = decodeReadiness(hexToBytes("FF 07 65 00"), "this_cycle");
    expect(r.mil).toBeUndefined();
    expect(r.dtcCount).toBeUndefined();
  });

  it("monitors carry mn/en names", () => {
    const cat = decodeReadiness(hexToBytes("00 07 65 00"), "since_clear").monitors.find(
      (m) => m.key === "catalyst",
    );
    expect(cat?.name).toEqual({ mn: "Катализатор", en: "Catalyst" });
  });

  it("rejects short data", () => {
    expect(() => decodeReadiness(hexToBytes("00 07 65"), "since_clear")).toThrow(RangeError);
  });

  it("summarizes supported / incomplete monitors", () => {
    expect(summarizeReadiness(decodeReadiness(hexToBytes("00 07 65 25"), "since_clear"))).toEqual({
      supported: 7,
      complete: 4,
      incomplete: ["catalyst", "evap_system", "o2_sensor"],
    });
  });
});

describe("assessRecentClear", () => {
  const readinessOk = decodeReadiness(hexToBytes("00 07 65 00"), "since_clear");
  const readinessBad = decodeReadiness(hexToBytes("00 07 65 65"), "since_clear");

  it("unknown without any data", () => {
    expect(assessRecentClear({})).toEqual({
      verdict: "unknown",
      reasons: [],
      heuristic: true,
      note: "battery_disconnect_also_resets",
    });
  });

  it("unlikely when counters are high and monitors complete", () => {
    const a = assessRecentClear({
      readiness: readinessOk,
      distanceSinceClearKm: 15000,
      warmupsSinceClear: 255,
      minutesSinceClear: 30000,
    });
    expect(a.verdict).toBe("unlikely");
    expect(a.reasons).toEqual([]);
  });

  it("likely when distance since clear is very low", () => {
    const a = assessRecentClear({ readiness: readinessOk, distanceSinceClearKm: 12 });
    expect(a.verdict).toBe("likely");
    expect(a.reasons).toEqual([
      { code: "distance_since_clear_low", value: 12, threshold: 50, strength: "strong" },
    ]);
  });

  it("possible with only weak signals", () => {
    const a = assessRecentClear({ distanceSinceClearKm: 150, warmupsSinceClear: 8 });
    expect(a.verdict).toBe("possible");
    expect(a.reasons.map((r) => [r.code, r.strength])).toEqual([
      ["distance_since_clear_low", "weak"],
      ["warmups_since_clear_low", "weak"],
    ]);
  });

  it("slow monitors incomplete is a weak signal", () => {
    const a = assessRecentClear({ readiness: readinessBad, distanceSinceClearKm: 5000 });
    expect(a.verdict).toBe("possible");
    expect(a.reasons).toEqual([
      {
        code: "slow_monitors_incomplete",
        value: 4,
        threshold: 2,
        strength: "weak",
        monitors: ["catalyst", "evap_system", "o2_sensor", "o2_heater"],
      },
    ]);
  });

  it("time since clear and thresholds are configurable", () => {
    expect(assessRecentClear({ minutesSinceClear: 90 }).verdict).toBe("likely");
    expect(assessRecentClear({ minutesSinceClear: 90 }, { minutesStrong: 30, minutesWeak: 60 }).verdict).toBe(
      "unlikely",
    );
  });

  it("ignores readiness from the current drive cycle", () => {
    const thisCycle = decodeReadiness(hexToBytes("00 07 65 65"), "this_cycle");
    expect(assessRecentClear({ readiness: thisCycle }).verdict).toBe("unknown");
  });
});
