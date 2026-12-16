import { describe, expect, it } from "vitest";
import {
  DEFAULT_PREPURCHASE_THRESHOLDS,
  PREPURCHASE_AREAS,
  assessPrePurchase,
  assessRecentClear,
  decodeMonitorTest,
  decodeReadiness,
  hexToBytes,
  type EcuMonitorTests,
  type OdometerReading,
  type PrePurchaseInput,
} from "../../src/index.js";

// MIL off, all supported monitors complete (misfire/fuel/components + catalyst/EVAP/O2/O2 heater).
const READY = decodeReadiness(hexToBytes("00076500"), "since_clear");
// MIL on, 3 codes, catalyst/EVAP/O2 incomplete.
const MIL_ON = decodeReadiness(hexToBytes("83076525"), "since_clear");

const odo = (ecu: string, km: number, verified = true): OdometerReading => ({
  source: verified ? "obd_pid_a6" : "profile:odometer",
  ecu,
  km,
  verified,
});

const ecuTests = (records: [mid: number, tid: number, value: number, min: number, max: number][]) =>
  [
    {
      ecu: "7E8",
      supportedMids: [...new Set(records.map((r) => r[0]))],
      tests: records.map(([mid, tid, value, min, max]) =>
        decodeMonitorTest({ mid, tid, unitId: 0x0b, value, min, max }),
      ),
      rawRecords: [],
      issues: [],
    },
  ] satisfies EcuMonitorTests[];

/** A healthy vehicle with every area checked except the hybrid battery (P2-04). */
const CLEAN: PrePurchaseInput = {
  dtcs: {
    stored: [{ ecu: "7E8", dtcs: [] }],
    pending: [{ ecu: "7E8", dtcs: [] }],
    permanent: [{ ecu: "7E8", dtcs: [] }],
  },
  readiness: READY,
  recentClear: assessRecentClear({ readiness: READY, distanceSinceClearKm: 5000 }),
  distanceWithMilKm: 0,
  odometers: [odo("7E8", 120_000), odo("7E9", 120_010)],
  monitorTests: ecuTests([[0x01, 0x01, 450, 0, 900]]),
};

describe("assessPrePurchase: clean vehicle", () => {
  it("scores 100 with no findings and lists the hybrid battery as not checked", () => {
    const a = assessPrePurchase(CLEAN);
    expect(a.findings).toEqual([]);
    expect(a.score).toBe(100);
    expect(a.band).toBe("good");
    expect(a.notChecked).toEqual(["hybrid_battery"]);
    expect(a.checks.find((c) => c.area === "hybrid_battery")).toEqual({
      area: "hybrid_battery",
      status: "not_checked",
      partial: false,
      reason: "not_implemented",
    });
    expect(a.coverage).toBe(0.91); // 10 of 11
    expect(a.confidence).toBe("high");
    expect(a.checks.map((c) => c.area)).toEqual(PREPURCHASE_AREAS);
    expect(a.heuristic).toBe(true);
  });

  it("a known non-hybrid gets full coverage", () => {
    const a = assessPrePurchase({ ...CLEAN, hybridBattery: "not_applicable" });
    expect(a.coverage).toBe(1);
    expect(a.notChecked).toEqual([]);
  });
});

describe("assessPrePurchase: findings table", () => {
  const t = DEFAULT_PREPURCHASE_THRESHOLDS;
  const cases: [name: string, input: PrePurchaseInput, id: string, severity: string, penalty: number][] = [
    [
      "stored codes (deduplicated across ECUs)",
      {
        ...CLEAN,
        dtcs: {
          ...CLEAN.dtcs!,
          stored: [
            { ecu: "7E8", dtcs: ["P0301", "P0420"] },
            { ecu: "7E9", dtcs: ["P0420"] },
          ],
        },
      },
      "stored_dtcs",
      "major",
      t.storedFirst + t.storedEach,
    ],
    [
      "pending codes",
      { ...CLEAN, dtcs: { ...CLEAN.dtcs!, pending: [{ ecu: "7E8", dtcs: ["P0133"] }] } },
      "pending_dtcs",
      "minor",
      t.pendingEach,
    ],
    [
      "permanent codes",
      { ...CLEAN, dtcs: { ...CLEAN.dtcs!, permanent: [{ ecu: "7E8", dtcs: ["P0420"] }] } },
      "permanent_dtcs",
      "major",
      t.permanent,
    ],
    [
      "recently cleared (likely)",
      { ...CLEAN, recentClear: assessRecentClear({ distanceSinceClearKm: 10 }) },
      "recent_clear_likely",
      "major",
      t.recentClearLikely,
    ],
    [
      "recently cleared (possible)",
      { ...CLEAN, recentClear: assessRecentClear({ distanceSinceClearKm: 150 }) },
      "recent_clear_possible",
      "minor",
      t.recentClearPossible,
    ],
    [
      "MIL went off by itself after driving with it on",
      { ...CLEAN, distanceWithMilKm: 42 },
      "driven_with_mil",
      "minor",
      t.drivenWithMil,
    ],
    [
      "odometer mismatch between modules (standard PID)",
      { ...CLEAN, odometers: [odo("7E8", 80_000), odo("7E9", 160_000)] },
      "odometer_mismatch",
      "critical",
      t.odometerMismatch,
    ],
    [
      "odometer mismatch with an unverified profile signal",
      { ...CLEAN, odometers: [odo("7E8", 80_000), odo("7C0", 160_000, false)] },
      "odometer_mismatch",
      "major",
      t.odometerMismatchUnverified,
    ],
    [
      "failed Mode 06 test",
      { ...CLEAN, monitorTests: ecuTests([[0x01, 0x01, 950, 0, 900]]) },
      "monitor_tests_failed",
      "minor",
      t.monitorFailedEach,
    ],
    [
      "weak hybrid battery",
      { ...CLEAN, hybridBattery: { healthPercent: 80, verified: true } },
      "hybrid_battery_weak",
      "minor",
      t.hybridWeak,
    ],
    [
      "poor hybrid battery",
      { ...CLEAN, hybridBattery: { healthPercent: 60, verified: true } },
      "hybrid_battery_weak",
      "major",
      t.hybridPoor,
    ],
  ];

  it.each(cases)("%s", (_name, input, id, severity, penalty) => {
    const a = assessPrePurchase(input);
    expect(a.findings.map((f) => f.id)).toEqual([id]);
    expect(a.findings[0]).toMatchObject({
      id,
      severity,
      penalty,
      textKey: `prepurchase.findings.${id}`,
      heuristic: true,
    });
    const expectedScore =
      severity === "critical" ? Math.min(100 - penalty, t.criticalScoreCap) : 100 - penalty;
    expect(a.score).toBe(expectedScore);
    expect(a.checks.find((c) => c.area === a.findings[0]!.area)?.status).toBe("issue");
  });

  it("MIL on with incomplete monitors: both findings, evidence carries the distance", () => {
    const a = assessPrePurchase({ ...CLEAN, readiness: MIL_ON, distanceWithMilKm: 230 });
    expect(a.findings.map((f) => f.id)).toEqual(["mil_on", "readiness_incomplete"]);
    expect(a.findings[0]!.evidence).toEqual({ distanceWithMilKm: 230 });
    expect(a.findings[1]!.evidence).toEqual({
      count: 3,
      supported: 7,
      monitors: ["catalyst", "evap_system", "o2_sensor"],
    });
    expect(a.score).toBe(100 - t.milOn - Math.min(t.readinessMax, 3 * t.readinessEach));
  });

  it("caps per-area penalties", () => {
    const many = Array.from({ length: 12 }, (_, i) => `P03${String(i).padStart(2, "0")}`);
    const a = assessPrePurchase({
      ...CLEAN,
      dtcs: { ...CLEAN.dtcs!, stored: [{ ecu: "7E8", dtcs: many }], pending: [{ ecu: "7E8", dtcs: many }] },
    });
    expect(a.findings.find((f) => f.id === "stored_dtcs")!.penalty).toBe(t.storedMax);
    expect(a.findings.find((f) => f.id === "pending_dtcs")!.penalty).toBe(t.pendingMax);
    expect(a.findings[0]!.evidence["count"]).toBe(12);
  });

  it("sorts by severity, then penalty, and never goes below 0", () => {
    const a = assessPrePurchase({
      ...CLEAN,
      readiness: MIL_ON,
      recentClear: assessRecentClear({ distanceSinceClearKm: 3 }),
      odometers: [odo("7E8", 10_000), odo("7E9", 90_000)],
      dtcs: {
        stored: [{ ecu: "7E8", dtcs: ["P0301", "P0302", "P0303", "P0304", "P0305", "P0306"] }],
        pending: [{ ecu: "7E8", dtcs: ["P0171", "P0174", "P0300"] }],
        permanent: [{ ecu: "7E8", dtcs: ["P0301"] }],
      },
    });
    expect(a.findings.map((f) => [f.severity, f.id])).toEqual([
      ["critical", "odometer_mismatch"],
      ["major", "stored_dtcs"],
      ["major", "mil_on"],
      ["major", "recent_clear_likely"],
      ["major", "permanent_dtcs"],
      ["minor", "pending_dtcs"],
      ["minor", "readiness_incomplete"],
    ]);
    expect(a.score).toBe(0);
    expect(a.band).toBe("bad");
  });

  it("bands follow the score", () => {
    const band = (score: number) =>
      assessPrePurchase(
        { ...CLEAN, hybridBattery: { healthPercent: 10, verified: true } },
        { hybridPoor: 100 - score },
      ).band;
    expect(band(80)).toBe("good");
    expect(band(79)).toBe("fair");
    expect(band(60)).toBe("fair");
    expect(band(59)).toBe("poor");
    expect(band(40)).toBe("poor");
    expect(band(39)).toBe("bad");
  });

  it("Mode 06 tests that look not run are info only and make the area partial", () => {
    const a = assessPrePurchase({
      ...CLEAN,
      monitorTests: ecuTests([
        [0x01, 0x01, 450, 0, 900],
        [0x21, 0x80, 0, 0, 0],
      ]),
    });
    expect(a.findings).toMatchObject([{ id: "monitor_tests_not_completed", severity: "info", penalty: 0 }]);
    expect(a.checks.find((c) => c.area === "monitor_tests")).toMatchObject({
      status: "ok",
      partial: true,
      reason: "partial",
    });
    expect(a.score).toBe(100);
  });
});

describe("assessPrePurchase: unknown inputs never count as good", () => {
  it("nothing read -> insufficient data, low confidence, every area not checked", () => {
    const a = assessPrePurchase({});
    expect(a.band).toBe("insufficient_data");
    expect(a.confidence).toBe("low");
    expect(a.coverage).toBe(0);
    expect(a.notChecked).toEqual(PREPURCHASE_AREAS);
    expect(a.findings).toEqual([]);
  });

  it("without the stored-DTC read the band is insufficient even when the rest is fine", () => {
    for (const stored of [null, []]) {
      const a = assessPrePurchase({ ...CLEAN, dtcs: { ...CLEAN.dtcs!, stored } });
      expect(a.band).toBe("insufficient_data");
      expect(a.checks.find((c) => c.area === "dtcs")).toMatchObject({
        status: "not_checked",
        reason: stored === null ? "read_failed" : "no_data",
      });
    }
  });

  it("a stored-DTC read that every ECU refused or failed is not checked, never clean", () => {
    for (const group of [
      { ecu: "7E8", dtcs: [], negativeResponse: 0x22 },
      { ecu: "7E8", dtcs: [], error: "NO DATA" },
    ]) {
      const a = assessPrePurchase({ ...CLEAN, dtcs: { ...CLEAN.dtcs!, stored: [group] } });
      expect(a.band).toBe("insufficient_data");
      expect(a.checks.find((c) => c.area === "dtcs")).toMatchObject({
        status: "not_checked",
        reason: "read_failed",
      });
    }
  });

  it("one ECU refusing the stored-DTC read makes DTCs partial", () => {
    const a = assessPrePurchase({
      ...CLEAN,
      dtcs: {
        ...CLEAN.dtcs!,
        stored: [
          { ecu: "7E8", dtcs: [] },
          { ecu: "7E9", dtcs: [], negativeResponse: 0x11 },
        ],
      },
    });
    expect(a.checks.find((c) => c.area === "dtcs")).toMatchObject({ status: "ok", partial: true });
  });

  it("missing pending/permanent or an ECU parse error makes DTCs partial", () => {
    const partial = (input: PrePurchaseInput) =>
      assessPrePurchase(input).checks.find((c) => c.area === "dtcs")!;
    expect(partial({ ...CLEAN, dtcs: { ...CLEAN.dtcs!, permanent: null } })).toMatchObject({
      status: "ok",
      partial: true,
    });
    expect(partial({ ...CLEAN, dtcs: { ...CLEAN.dtcs!, pending: [] } }).partial).toBe(true);
    expect(
      partial({
        ...CLEAN,
        dtcs: {
          ...CLEAN.dtcs!,
          stored: [
            { ecu: "7E8", dtcs: [] },
            { ecu: "7E9", dtcs: [], error: "bad length" },
          ],
        },
      }).partial,
    ).toBe(true);
    expect(partial(CLEAN).partial).toBe(false);
  });

  it("lowers confidence as areas go missing", () => {
    const typical = assessPrePurchase({ ...CLEAN, odometers: [odo("7E8", 120_000)], monitorTests: [] });
    expect(typical.notChecked).toEqual(["odometer", "monitor_tests", "hybrid_battery"]);
    expect(typical.checks.find((c) => c.area === "odometer")!.reason).toBe("single_source");
    expect(typical.checks.find((c) => c.area === "monitor_tests")!.reason).toBe("no_data");
    expect(typical.coverage).toBe(0.64); // 7 of 11
    expect(typical.confidence).toBe("medium");
    expect(typical.band).toBe("good"); // listed as not checked, shown with medium confidence

    const sparse = assessPrePurchase({ dtcs: CLEAN.dtcs });
    expect(sparse.confidence).toBe("low");
    expect(sparse.band).toBe("insufficient_data");
    expect(sparse.score).toBe(100);
  });

  it("unknown recent-clear verdict, non-CAN Mode 06 and odd readiness are not checked", () => {
    const a = assessPrePurchase({
      ...CLEAN,
      recentClear: assessRecentClear({}),
      readiness: decodeReadiness(hexToBytes("00000000"), "since_clear"),
      monitorTests: [
        {
          ecu: "10",
          supportedMids: [1],
          tests: [],
          rawRecords: [{ tid: 1, data: hexToBytes("01") }],
          issues: [],
        },
      ],
    });
    const reason = (area: string) => a.checks.find((c) => c.area === area)!.reason;
    expect(reason("recent_clear")).toBe("no_data");
    expect(reason("readiness")).toBe("not_supported");
    expect(reason("monitor_tests")).toBe("not_supported");
    // MIL itself is still known from PID 01.
    expect(a.checks.find((c) => c.area === "mil")!.status).toBe("ok");
  });

  it("PID 41 (this drive cycle) is not used for MIL/readiness", () => {
    const a = assessPrePurchase({
      ...CLEAN,
      readiness: decodeReadiness(hexToBytes("00076525"), "this_cycle"),
    });
    expect(a.notChecked).toEqual(expect.arrayContaining(["mil", "readiness"]));
  });

  it("an unverified hybrid estimate counts half", () => {
    const a = assessPrePurchase({ ...CLEAN, hybridBattery: { healthPercent: 95, verified: false } });
    expect(a.checks.find((c) => c.area === "hybrid_battery")).toMatchObject({ status: "ok", partial: true });
    expect(a.coverage).toBe(0.95);
    expect(
      assessPrePurchase({ ...CLEAN, hybridBattery: { healthPercent: Number.NaN, verified: true } })
        .notChecked,
    ).toEqual(["hybrid_battery"]);
  });
});
