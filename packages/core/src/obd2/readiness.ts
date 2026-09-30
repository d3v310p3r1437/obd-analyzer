// Readiness monitors (Mode 01 PID 01 "since DTCs cleared", PID 41 "this drive cycle") — SAE J1979.

import type { LocalizedName } from "./pids.js";

export type ReadinessSource = "since_clear" | "this_cycle";

export interface MonitorStatus {
  key: string;
  name: LocalizedName;
  supported: boolean;
  /** null when the monitor is not supported. */
  complete: boolean | null;
}

export interface Readiness {
  source: ReadinessSource;
  /** Only for PID 01; byte A of PID 41 is reserved. */
  mil?: boolean;
  dtcCount?: number;
  ignition: "spark" | "compression";
  monitors: MonitorStatus[];
}

type MonitorDef = [bit: number, key: string, name: LocalizedName];

// Byte B: bits 0-2 availability, bits 4-6 incompleteness (1 = not complete).
const COMMON: MonitorDef[] = [
  [0, "misfire", { mn: "Тэсрэлт алдагдах (misfire)", en: "Misfire" }],
  [1, "fuel_system", { mn: "Түлшний систем", en: "Fuel system" }],
  [2, "components", { mn: "Бүрэлдэхүүн хэсгүүд", en: "Comprehensive components" }],
];

// Bytes C (availability) / D (incompleteness).
const SPARK: MonitorDef[] = [
  [0, "catalyst", { mn: "Катализатор", en: "Catalyst" }],
  [1, "heated_catalyst", { mn: "Халаагууртай катализатор", en: "Heated catalyst" }],
  [2, "evap_system", { mn: "Ууршилтын систем (EVAP)", en: "Evaporative system" }],
  [3, "secondary_air", { mn: "Хоёрдогч агаарын систем", en: "Secondary air system" }],
  // Older J1979 revisions: A/C refrigerant; newer: gasoline particulate filter.
  [
    4,
    "gpf_or_ac",
    { mn: "Бензиний тоосонцрын шүүлтүүр / A/C хөргөгч", en: "Gasoline particulate filter / A/C refrigerant" },
  ],
  [5, "o2_sensor", { mn: "Хүчилтөрөгчийн мэдрэгч", en: "Oxygen sensor" }],
  [6, "o2_heater", { mn: "Хүчилтөрөгчийн мэдрэгчийн халаагуур", en: "Oxygen sensor heater" }],
  [7, "egr_vvt", { mn: "EGR / хувьсах хавхлагын систем", en: "EGR and/or VVT system" }],
];

const COMPRESSION: MonitorDef[] = [
  [0, "nmhc_catalyst", { mn: "NMHC катализатор", en: "NMHC catalyst" }],
  [1, "nox_scr", { mn: "NOx / SCR систем", en: "NOx/SCR monitor" }],
  [3, "boost_pressure", { mn: "Турбо даралт", en: "Boost pressure" }],
  [5, "exhaust_gas_sensor", { mn: "Утааны хийн мэдрэгч", en: "Exhaust gas sensor" }],
  [6, "pm_filter", { mn: "Тоосонцрын шүүлтүүр (DPF)", en: "PM filter" }],
  [7, "egr_vvt", { mn: "EGR / хувьсах хавхлагын систем", en: "EGR and/or VVT system" }],
];

function monitor([bit, key, name]: MonitorDef, available: number, incomplete: number): MonitorStatus {
  const supported = ((available >> bit) & 1) === 1;
  return { key, name, supported, complete: supported ? ((incomplete >> bit) & 1) === 0 : null };
}

/** Decodes the 4 data bytes of PID 01 (since codes cleared) or PID 41 (this drive cycle). */
export function decodeReadiness(data: Uint8Array, source: ReadinessSource): Readiness {
  if (data.length < 4) throw new RangeError("readiness data is 4 bytes");
  const [a, b, c, d] = data as unknown as [number, number, number, number];
  const ignition = (b & 0x08) !== 0 ? "compression" : "spark";
  const monitors = [
    ...COMMON.map(([bit, key, name]) => monitor([bit, key, name], b, b >> 4)),
    ...(ignition === "spark" ? SPARK : COMPRESSION).map((m) => monitor(m, c, d)),
  ];
  const base: Readiness = { source, ignition, monitors };
  if (source === "since_clear") {
    base.mil = (a & 0x80) !== 0;
    base.dtcCount = a & 0x7f;
  }
  return base;
}

export function summarizeReadiness(r: Readiness): {
  supported: number;
  complete: number;
  incomplete: string[];
} {
  const supported = r.monitors.filter((m) => m.supported);
  const incomplete = supported.filter((m) => m.complete === false).map((m) => m.key);
  return { supported: supported.length, complete: supported.length - incomplete.length, incomplete };
}

// -- "codes recently cleared?" ------------------------------------------------------------------

export interface RecentClearInput {
  /** PID 01 readiness (PID 41 is ignored: it only describes the current drive cycle). */
  readiness?: Readiness;
  /** PID 31. */
  distanceSinceClearKm?: number;
  /** PID 30. */
  warmupsSinceClear?: number;
  /** PID 4E. */
  minutesSinceClear?: number;
}

export interface RecentClearThresholds {
  distanceStrong: number;
  distanceWeak: number;
  warmupsStrong: number;
  warmupsWeak: number;
  minutesStrong: number;
  minutesWeak: number;
  /** Number of incomplete slow monitors (catalyst, EVAP, O2, ...) that counts as a signal. */
  slowIncomplete: number;
}

/** Heuristic defaults, not from a standard. Tune with real-vehicle traces (P0-08). */
export const DEFAULT_RECENT_CLEAR_THRESHOLDS: RecentClearThresholds = {
  distanceStrong: 50,
  distanceWeak: 200,
  warmupsStrong: 3,
  warmupsWeak: 10,
  minutesStrong: 120,
  minutesWeak: 600,
  slowIncomplete: 2,
};

/** Monitors that typically need long or specific drive cycles to complete. */
const SLOW_MONITORS = new Set([
  "catalyst",
  "heated_catalyst",
  "evap_system",
  "secondary_air",
  "o2_sensor",
  "o2_heater",
  "egr_vvt",
  "nmhc_catalyst",
  "nox_scr",
  "pm_filter",
]);

export interface RecentClearReason {
  code:
    | "distance_since_clear_low"
    | "warmups_since_clear_low"
    | "time_since_clear_low"
    | "slow_monitors_incomplete";
  value: number;
  threshold: number;
  strength: "strong" | "weak";
  monitors?: string[];
}

export interface RecentClearAssessment {
  verdict: "likely" | "possible" | "unlikely" | "unknown";
  reasons: RecentClearReason[];
  /** Always true: thresholds are heuristics, show them as such in the UI. */
  heuristic: true;
  /** Disconnecting the battery (or some ECU resets) looks the same as clearing codes. */
  note: "battery_disconnect_also_resets";
}

function counterReason(
  code: RecentClearReason["code"],
  value: number | undefined,
  strong: number,
  weak: number,
): RecentClearReason | undefined {
  if (value === undefined) return undefined;
  if (value <= strong) return { code, value, threshold: strong, strength: "strong" };
  if (value <= weak) return { code, value, threshold: weak, strength: "weak" };
  return undefined;
}

/** Were the DTCs cleared recently (e.g. right before a used-car sale)? */
export function assessRecentClear(
  input: RecentClearInput,
  thresholds: Partial<RecentClearThresholds> = {},
): RecentClearAssessment {
  const t = { ...DEFAULT_RECENT_CLEAR_THRESHOLDS, ...thresholds };
  const readiness = input.readiness?.source === "since_clear" ? input.readiness : undefined;
  const hasData =
    readiness !== undefined ||
    input.distanceSinceClearKm !== undefined ||
    input.warmupsSinceClear !== undefined ||
    input.minutesSinceClear !== undefined;

  const reasons: RecentClearReason[] = [];
  const push = (r: RecentClearReason | undefined) => {
    if (r) reasons.push(r);
  };
  push(
    counterReason("distance_since_clear_low", input.distanceSinceClearKm, t.distanceStrong, t.distanceWeak),
  );
  push(counterReason("warmups_since_clear_low", input.warmupsSinceClear, t.warmupsStrong, t.warmupsWeak));
  push(counterReason("time_since_clear_low", input.minutesSinceClear, t.minutesStrong, t.minutesWeak));
  if (readiness) {
    const slow = readiness.monitors
      .filter((m) => m.complete === false && SLOW_MONITORS.has(m.key))
      .map((m) => m.key);
    if (slow.length >= t.slowIncomplete) {
      reasons.push({
        code: "slow_monitors_incomplete",
        value: slow.length,
        threshold: t.slowIncomplete,
        strength: "weak",
        monitors: slow,
      });
    }
  }

  let verdict: RecentClearAssessment["verdict"];
  if (!hasData) verdict = "unknown";
  else if (reasons.some((r) => r.strength === "strong")) verdict = "likely";
  else if (reasons.length > 0) verdict = "possible";
  else verdict = "unlikely";
  return { verdict, reasons, heuristic: true, note: "battery_disconnect_also_resets" };
}
