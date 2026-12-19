import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_THRESHOLDS as T,
  type TelemetrySample,
  batteryRule,
  dtcRule,
  evaluateLastGasp,
  evaluateOffline,
  evaluateTelemetry,
  initialAlertState,
  motionRule,
  nextBatteryLevel,
  normalizeDtcs,
  offlineLimitMs,
  overheatRule,
} from "../src/alerts/rules.js";
import type { AlertState } from "../src/ports/devices.js";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 0, 1);

const sample = (over: Partial<TelemetrySample> = {}): TelemetrySample => ({
  ts: T0,
  powerState: "STANDBY",
  batteryMv: 12_600,
  ignition: false,
  speedKmh: null,
  dtcs: null,
  motion: null,
  coolantC: null,
  ...over,
});

const types = (r: { alerts: { type: string }[] }) => r.alerts.map((a) => a.type);

describe("battery rule", () => {
  it("uses the PLAN §5.2 thresholds (12.2 V low, 11.8 V cutoff)", () => {
    expect(T.batteryLowMv).toBe(12_200);
    expect(T.batteryCutoffMv).toBe(11_800);
    expect(nextBatteryLevel("ok", 12_200, false)).toBe("ok");
    expect(nextBatteryLevel("ok", 12_199, false)).toBe("low");
    expect(nextBatteryLevel("ok", 11_800, false)).toBe("low");
    expect(nextBatteryLevel("ok", 11_799, false)).toBe("cutoff");
  });

  it("clears a level only above threshold + hysteresis", () => {
    // low → stays low until 12.2 V + 0.2 V
    expect(nextBatteryLevel("low", 12_300, false)).toBe("low");
    expect(nextBatteryLevel("low", 12_399, false)).toBe("low");
    expect(nextBatteryLevel("low", 12_400, false)).toBe("ok");
    // cutoff → stays cutoff until 11.8 V + 0.2 V, then low until 12.4 V
    expect(nextBatteryLevel("cutoff", 11_900, false)).toBe("cutoff");
    expect(nextBatteryLevel("cutoff", 12_000, false)).toBe("low");
    expect(nextBatteryLevel("cutoff", 12_500, false)).toBe("ok");
    // low can still drop to cutoff
    expect(nextBatteryLevel("low", 11_700, false)).toBe("cutoff");
  });

  it("never worsens with the ignition on (cranking dips), but may recover", () => {
    expect(nextBatteryLevel("ok", 10_500, true)).toBe("ok");
    expect(nextBatteryLevel("low", 11_000, true)).toBe("low");
    expect(nextBatteryLevel("low", 14_200, true)).toBe("ok");
  });

  it("alerts once per worsening, silently on recovery", () => {
    let state = initialAlertState();
    const r1 = batteryRule(state, sample({ batteryMv: 12_100 }));
    expect(r1.alerts).toEqual([
      { type: "battery_low", severity: "warning", at: T0, details: { batteryMv: 12_100 } },
    ]);
    state = r1.state;
    // Flapping around 12.2 V raises nothing new.
    for (const mv of [12_250, 12_150, 12_300, 12_190]) {
      const r = batteryRule(state, sample({ batteryMv: mv }));
      expect(r.alerts).toEqual([]);
      state = r.state;
    }
    const r2 = batteryRule(state, sample({ batteryMv: 11_700 }));
    expect(types(r2)).toEqual(["battery_cutoff"]);
    expect(r2.alerts[0]?.severity).toBe("critical");
    const r3 = batteryRule(r2.state, sample({ batteryMv: 12_800 }));
    expect(r3.alerts).toEqual([]);
    expect(r3.state.battery).toBe("ok");
    // A fresh drop after recovery alerts again.
    expect(types(batteryRule(r3.state, sample({ batteryMv: 12_000 })))).toEqual(["battery_low"]);
  });

  it("goes straight from ok to cutoff with one cutoff alert", () => {
    expect(types(batteryRule(initialAlertState(), sample({ batteryMv: 11_000 })))).toEqual([
      "battery_cutoff",
    ]);
  });
});

describe("motion while parked", () => {
  it("alerts on the IMU flag or GNSS speed with the ignition off", () => {
    expect(types(motionRule(initialAlertState(), sample({ motion: true })))).toEqual(["motion_while_parked"]);
    const bySpeed = motionRule(initialAlertState(), sample({ speedKmh: 12 }));
    expect(bySpeed.alerts[0]?.details).toEqual({ speedKmh: 12 });
    // At or below the GNSS noise threshold: nothing.
    expect(motionRule(initialAlertState(), sample({ speedKmh: T.parkedSpeedKmh })).alerts).toEqual([]);
    // Ignition on = someone is driving.
    expect(
      motionRule(initialAlertState(), sample({ motion: true, ignition: true, speedKmh: 40 })).alerts,
    ).toEqual([]);
    expect(motionRule(initialAlertState(), sample({ motion: false })).alerts).toEqual([]);
  });

  it("raises at most one alert per cooldown", () => {
    const first = motionRule(initialAlertState(), sample({ motion: true }));
    const again = motionRule(first.state, sample({ motion: true, ts: T0 + T.motionCooldownMs - 1 }));
    expect(again.alerts).toEqual([]);
    const later = motionRule(first.state, sample({ motion: true, ts: T0 + T.motionCooldownMs }));
    expect(types(later)).toEqual(["motion_while_parked"]);
  });
});

describe("new DTC rule", () => {
  it("reports only codes that were not in the previous set", () => {
    const first = dtcRule(initialAlertState(), sample({ dtcs: ["P0420", "P0301", "P0301"] }));
    expect(first.alerts).toEqual([
      { type: "new_dtc", severity: "warning", at: T0, details: { codes: ["P0301", "P0420"] } },
    ]);
    expect(first.state.dtcs).toEqual(["P0301", "P0420"]);

    const same = dtcRule(first.state, sample({ dtcs: ["P0420", "P0301"] }));
    expect(same.alerts).toEqual([]);

    const more = dtcRule(same.state, sample({ dtcs: ["P0420", "P0171"] }));
    expect(more.alerts[0]?.details.codes).toEqual(["P0171"]);
    // A code that was cleared and comes back is new again.
    const back = dtcRule(more.state, sample({ dtcs: ["P0420", "P0171", "P0301"] }));
    expect(back.alerts[0]?.details.codes).toEqual(["P0301"]);
  });

  it("keeps the previous set when the sample did not read DTCs", () => {
    const first = dtcRule(initialAlertState(), sample({ dtcs: ["P0420"] }));
    const noRead = dtcRule(first.state, sample({ dtcs: null }));
    expect(noRead.alerts).toEqual([]);
    expect(noRead.state.dtcs).toEqual(["P0420"]);
    // An empty read clears the set without an alert.
    expect(dtcRule(first.state, sample({ dtcs: [] })).state.dtcs).toEqual([]);
  });

  it("normalizes codes", () => {
    expect(normalizeDtcs(["p0420", "P0301", "P0420"])).toEqual(["P0301", "P0420"]);
  });
});

describe("overheat rule", () => {
  it("alerts once per episode with hysteresis", () => {
    const below = overheatRule(initialAlertState(), sample({ coolantC: T.coolantOverheatC - 1 }));
    expect(below.alerts).toEqual([]);
    const hot = overheatRule(below.state, sample({ coolantC: T.coolantOverheatC }));
    expect(hot.alerts).toEqual([
      { type: "overheat", severity: "critical", at: T0, details: { coolantC: 110 } },
    ]);
    const stillHot = overheatRule(hot.state, sample({ coolantC: 107 }));
    expect(stillHot.alerts).toEqual([]);
    expect(stillHot.state.overheat).toBe(true);
    const cooled = overheatRule(
      stillHot.state,
      sample({ coolantC: T.coolantOverheatC - T.coolantHysteresisC - 1 }),
    );
    expect(cooled.state.overheat).toBe(false);
    expect(types(overheatRule(cooled.state, sample({ coolantC: 115 })))).toEqual(["overheat"]);
    // No reading: unchanged.
    expect(overheatRule(hot.state, sample({ coolantC: null })).state.overheat).toBe(true);
  });
});

describe("evaluateTelemetry", () => {
  it("runs every rule and remembers time and power state", () => {
    const r = evaluateTelemetry(
      initialAlertState(),
      sample({ batteryMv: 12_000, motion: true, dtcs: ["P0300"], coolantC: 120, powerState: "SLEEP" }),
      T0 + 500,
    );
    expect(types(r).sort()).toEqual(["battery_low", "motion_while_parked", "new_dtc", "overheat"]);
    expect(r.state).toMatchObject({ lastTs: T0, lastReceivedAt: T0 + 500, lastPowerState: "SLEEP" });
  });

  it("does not evaluate backfilled samples older than the newest one", () => {
    const newer = evaluateTelemetry(initialAlertState(), sample({ ts: T0 + 10 * MINUTE }), T0 + 10 * MINUTE);
    const old = evaluateTelemetry(
      newer.state,
      sample({ ts: T0, batteryMv: 11_000, motion: true }),
      T0 + 11 * MINUTE,
    );
    expect(old.alerts).toEqual([]);
    expect(old.state.battery).toBe("ok");
    expect(old.state.lastTs).toBe(T0 + 10 * MINUTE);
    expect(old.state.lastReceivedAt).toBe(T0 + 11 * MINUTE);
  });
});

describe("last gasp and offline", () => {
  const seen = (powerState: AlertState["lastPowerState"], at = T0): AlertState => ({
    ...initialAlertState(),
    lastReceivedAt: at,
    lastPowerState: powerState,
  });

  it("battery disconnected is critical and suppresses the offline alert", () => {
    const r = evaluateLastGasp(seen("STANDBY"), { ts: T0 + 1000, batteryMv: 9000 }, T0 + 2000);
    expect(r.alerts).toEqual([
      { type: "battery_disconnected", severity: "critical", at: T0 + 1000, details: { batteryMv: 9000 } },
    ]);
    expect(evaluateOffline(r.state, T0 + 10 * 60 * MINUTE).alerts).toEqual([]);
  });

  it("depends on the power state", () => {
    expect(offlineLimitMs("DRIVING")).toBe(T.offlineActiveMs);
    expect(offlineLimitMs("STANDBY")).toBe(T.offlineActiveMs);
    expect(offlineLimitMs("SLEEP")).toBe(T.offlineSleepMs);
    // PLAN §5.2: LOW_BATT and CUTOFF stop telemetry on purpose.
    expect(offlineLimitMs("LOW_BATT")).toBeNull();
    expect(offlineLimitMs("CUTOFF")).toBeNull();
    expect(offlineLimitMs(null)).toBeNull();

    expect(evaluateOffline(seen("STANDBY"), T0 + T.offlineActiveMs - 1).alerts).toEqual([]);
    const off = evaluateOffline(seen("STANDBY"), T0 + T.offlineActiveMs);
    expect(off.alerts).toEqual([
      {
        type: "device_offline",
        severity: "warning",
        at: T0 + T.offlineActiveMs,
        details: { lastSeenAt: T0 },
      },
    ]);
    // Once per silence.
    expect(evaluateOffline(off.state, T0 + 10 * T.offlineActiveMs).alerts).toEqual([]);
    expect(evaluateOffline(seen("SLEEP"), T0 + T.offlineActiveMs).alerts).toEqual([]);
    expect(types(evaluateOffline(seen("SLEEP"), T0 + T.offlineSleepMs))).toEqual(["device_offline"]);
    expect(evaluateOffline(seen("CUTOFF"), T0 + 100 * T.offlineSleepMs).alerts).toEqual([]);
    expect(evaluateOffline(initialAlertState(), T0 + 100 * T.offlineSleepMs).alerts).toEqual([]);
  });

  it("a new message re-arms the offline alert", () => {
    const off = evaluateOffline(seen("STANDBY"), T0 + T.offlineActiveMs);
    const back = evaluateTelemetry(off.state, sample({ ts: T0 + 20 * MINUTE }), T0 + 20 * MINUTE);
    expect(back.state.offlineAlerted).toBe(false);
    expect(types(evaluateOffline(back.state, T0 + 20 * MINUTE + T.offlineActiveMs))).toEqual([
      "device_offline",
    ]);
  });

  it("thresholds are frozen", () => {
    expect(Object.isFrozen(T)).toBe(true);
  });
});
