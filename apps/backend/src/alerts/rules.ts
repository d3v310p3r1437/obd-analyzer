import type {
  AlertDetails,
  AlertSeverity,
  AlertState,
  AlertType,
  BatteryLevel,
  PowerState,
} from "../ports/devices.js";

/**
 * Alert rules (PLAN §3 T2, §5.2) as pure functions: previous state + one input → next state + alerts.
 * No I/O, no clock: callers pass every time. Every threshold is a HEURISTIC until a mechanic and bench
 * measurements confirm it (docs/OWNER-ACTIONS.md, "P3-06").
 */

export interface AlertThresholds {
  /** PLAN §5.2 LOW_BATT. Battery below this with ignition off → battery_low. */
  batteryLowMv: number;
  /** PLAN §5.2 CUTOFF. Below this with ignition off → battery_cutoff. */
  batteryCutoffMv: number;
  /** A level clears only once the voltage is this much above its threshold (no flapping alerts). */
  batteryHysteresisMv: number;
  /** Engine coolant at or above this → overheat. */
  coolantOverheatC: number;
  /** Overheat clears below `coolantOverheatC - coolantHysteresisC`. */
  coolantHysteresisC: number;
  /** GNSS speed above this with ignition off counts as moving while parked (towing, theft). */
  parkedSpeedKmh: number;
  /** At most one motion_while_parked alert per this period. */
  motionCooldownMs: number;
  /** No message for this long while DRIVING or STANDBY → device_offline. */
  offlineActiveMs: number;
  /**
   * No message for this long while SLEEP → device_offline. Depends on the sleep heartbeat interval that
   * P3-03 (power state machine) will fix. LOW_BATT and CUTOFF stop telemetry on purpose (PLAN §5.2), so
   * they never raise device_offline.
   */
  offlineSleepMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Heuristic defaults (docs/OWNER-ACTIONS.md "P3-06"). Voltages from PLAN §5.2 / firmware power.h. */
export const DEFAULT_ALERT_THRESHOLDS: Readonly<AlertThresholds> = Object.freeze({
  batteryLowMv: 12_200,
  batteryCutoffMv: 11_800,
  batteryHysteresisMv: 200,
  coolantOverheatC: 110,
  coolantHysteresisC: 5,
  parkedSpeedKmh: 5,
  motionCooldownMs: 15 * MINUTE,
  offlineActiveMs: 15 * MINUTE,
  offlineSleepMs: 26 * HOUR,
});

/** One telemetry sample as the rules see it (device time in ms). */
export interface TelemetrySample {
  ts: number;
  powerState: PowerState;
  batteryMv: number;
  ignition: boolean;
  speedKmh: number | null;
  dtcs: string[] | null;
  motion: boolean | null;
  coolantC: number | null;
}

export interface AlertDraft {
  type: AlertType;
  severity: AlertSeverity;
  at: number;
  details: AlertDetails;
}

export interface RuleResult {
  state: AlertState;
  alerts: AlertDraft[];
}

export const ALERT_SEVERITY: Readonly<Record<AlertType, AlertSeverity>> = Object.freeze({
  battery_low: "warning",
  battery_cutoff: "critical",
  battery_disconnected: "critical",
  motion_while_parked: "critical",
  new_dtc: "warning",
  overheat: "critical",
  device_offline: "warning",
});

const draft = (type: AlertType, at: number, details: AlertDetails): AlertDraft => ({
  type,
  severity: ALERT_SEVERITY[type],
  at,
  details,
});

export function initialAlertState(): AlertState {
  return {
    battery: "ok",
    overheat: false,
    dtcs: null,
    lastMotionAlertAt: null,
    lastTs: null,
    lastReceivedAt: null,
    lastPowerState: null,
    offlineAlerted: false,
  };
}

const BATTERY_RANK: Record<BatteryLevel, number> = { ok: 0, low: 1, cutoff: 2 };

/**
 * Battery level with hysteresis. A level is entered below its threshold and left only at
 * threshold + hysteresis or more. With the ignition on (cranking dips, alternator charging) the level may
 * only improve, never worsen, so engine start never raises a false alert.
 */
export function nextBatteryLevel(
  prev: BatteryLevel,
  batteryMv: number,
  ignition: boolean,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): BatteryLevel {
  let next: BatteryLevel;
  if (prev === "cutoff") {
    if (batteryMv < t.batteryCutoffMv + t.batteryHysteresisMv) next = "cutoff";
    else if (batteryMv < t.batteryLowMv + t.batteryHysteresisMv) next = "low";
    else next = "ok";
  } else if (prev === "low") {
    if (batteryMv < t.batteryCutoffMv) next = "cutoff";
    else if (batteryMv < t.batteryLowMv + t.batteryHysteresisMv) next = "low";
    else next = "ok";
  } else {
    if (batteryMv < t.batteryCutoffMv) next = "cutoff";
    else if (batteryMv < t.batteryLowMv) next = "low";
    else next = "ok";
  }
  if (ignition && BATTERY_RANK[next] > BATTERY_RANK[prev]) return prev;
  return next;
}

/** battery_low / battery_cutoff when the level gets worse. Recovery is silent. */
export function batteryRule(
  state: AlertState,
  s: TelemetrySample,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): RuleResult {
  const level = nextBatteryLevel(state.battery, s.batteryMv, s.ignition, t);
  const alerts: AlertDraft[] = [];
  if (BATTERY_RANK[level] > BATTERY_RANK[state.battery]) {
    alerts.push(
      draft(level === "cutoff" ? "battery_cutoff" : "battery_low", s.ts, { batteryMv: s.batteryMv }),
    );
  }
  return { state: { ...state, battery: level }, alerts };
}

/** Ignition off and the IMU reports motion or GNSS reports speed: someone may be moving the car. */
export function motionRule(
  state: AlertState,
  s: TelemetrySample,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): RuleResult {
  const moving = s.motion === true || (s.speedKmh !== null && s.speedKmh > t.parkedSpeedKmh);
  if (s.ignition || !moving) return { state, alerts: [] };
  if (state.lastMotionAlertAt !== null && s.ts - state.lastMotionAlertAt < t.motionCooldownMs) {
    return { state, alerts: [] };
  }
  const details: AlertDetails = s.speedKmh === null ? {} : { speedKmh: s.speedKmh };
  return {
    state: { ...state, lastMotionAlertAt: s.ts },
    alerts: [draft("motion_while_parked", s.ts, details)],
  };
}

/** Sorted, de-duplicated, upper-case. */
export function normalizeDtcs(codes: readonly string[]): string[] {
  return [...new Set(codes.map((c) => c.toUpperCase()))].sort();
}

/**
 * new_dtc for codes that were not in the previous set. A sample without a DTC read (null) keeps the
 * previous set. The first read of a binding counts every code as new (the owner has not seen them).
 */
export function dtcRule(state: AlertState, s: TelemetrySample): RuleResult {
  if (s.dtcs === null) return { state, alerts: [] };
  const current = normalizeDtcs(s.dtcs);
  const previous = new Set(state.dtcs ?? []);
  const added = current.filter((c) => !previous.has(c));
  return {
    state: { ...state, dtcs: current },
    alerts: added.length > 0 ? [draft("new_dtc", s.ts, { codes: added })] : [],
  };
}

/** Coolant temperature with hysteresis; one alert per overheat episode. */
export function overheatRule(
  state: AlertState,
  s: TelemetrySample,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): RuleResult {
  if (s.coolantC === null) return { state, alerts: [] };
  if (!state.overheat && s.coolantC >= t.coolantOverheatC) {
    return {
      state: { ...state, overheat: true },
      alerts: [draft("overheat", s.ts, { coolantC: s.coolantC })],
    };
  }
  if (state.overheat && s.coolantC < t.coolantOverheatC - t.coolantHysteresisC) {
    return { state: { ...state, overheat: false }, alerts: [] };
  }
  return { state, alerts: [] };
}

/**
 * Every telemetry rule for one accepted sample. A sample older than the newest evaluated one (a buffered
 * backlog sent after a reconnect) only refreshes `lastReceivedAt`: evaluating it would compare against a
 * newer state and raise stale alerts.
 */
export function evaluateTelemetry(
  prev: AlertState,
  s: TelemetrySample,
  receivedAt: number,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): RuleResult {
  const seen: AlertState = { ...prev, lastReceivedAt: receivedAt, offlineAlerted: false };
  if (prev.lastTs !== null && s.ts < prev.lastTs) return { state: seen, alerts: [] };

  let state: AlertState = { ...seen, lastTs: s.ts, lastPowerState: s.powerState };
  const alerts: AlertDraft[] = [];
  const rules: ((st: AlertState, sample: TelemetrySample, th: AlertThresholds) => RuleResult)[] = [
    batteryRule,
    motionRule,
    dtcRule,
    overheatRule,
  ];
  for (const rule of rules) {
    const r = rule(state, s, t);
    state = r.state;
    alerts.push(...r.alerts);
  }
  return { state, alerts };
}

/** Device event "last_gasp": the supercapacitor message sent when the battery is disconnected. */
export interface LastGaspEvent {
  ts: number;
  batteryMv: number | null;
}

/**
 * battery_disconnected. The device loses power right after, so the offline alert is suppressed until it
 * sends again.
 */
export function evaluateLastGasp(prev: AlertState, e: LastGaspEvent, receivedAt: number): RuleResult {
  const details: AlertDetails = e.batteryMv === null ? {} : { batteryMv: e.batteryMv };
  return {
    state: { ...prev, lastReceivedAt: receivedAt, offlineAlerted: true },
    alerts: [draft("battery_disconnected", e.ts, details)],
  };
}

/** How long silence is normal in a power state; null = silence is expected (no offline alert). */
export function offlineLimitMs(
  powerState: PowerState | null,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): number | null {
  switch (powerState) {
    case "DRIVING":
    case "STANDBY":
      return t.offlineActiveMs;
    case "SLEEP":
      return t.offlineSleepMs;
    case "LOW_BATT":
    case "CUTOFF":
    case null:
      return null;
  }
}

/** device_offline once per silence, by server time. Run periodically for every bound device. */
export function evaluateOffline(
  prev: AlertState,
  now: number,
  t: AlertThresholds = DEFAULT_ALERT_THRESHOLDS,
): RuleResult {
  if (prev.offlineAlerted || prev.lastReceivedAt === null) return { state: prev, alerts: [] };
  const limit = offlineLimitMs(prev.lastPowerState, t);
  if (limit === null || now - prev.lastReceivedAt < limit) return { state: prev, alerts: [] };
  return {
    state: { ...prev, offlineAlerted: true },
    alerts: [draft("device_offline", now, { lastSeenAt: prev.lastReceivedAt })],
  };
}
