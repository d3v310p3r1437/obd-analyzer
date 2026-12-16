// Pre-purchase check (P2-06): findings, coverage and a combined 0-100 score. Pure functions.
//
// Every weight, penalty and band edge here is a heuristic (no real-vehicle traces yet, P0-08) and
// needs a mechanic's review. Inputs that are missing or could not be read are listed as
// "not checked" and lower the confidence; they never count as a good result.

import type { EcuDtcs } from "../obd2/dtcs.js";
import type { EcuMonitorTests } from "../obd2/mode06.js";
import type { Readiness, RecentClearAssessment } from "../obd2/readiness.js";
import {
  DEFAULT_ODOMETER_THRESHOLDS,
  checkOdometerConsistency,
  type OdometerConsistency,
  type OdometerReading,
  type OdometerThresholds,
} from "./odometer.js";

/** DTCs per kind; null = the request failed or was not made. */
export interface PrePurchaseDtcs {
  stored: EcuDtcs[] | null;
  pending: EcuDtcs[] | null;
  permanent: EcuDtcs[] | null;
}

/** Hybrid battery result for the check; `hybridPrePurchaseInput` builds it from the P2-04 analysis. */
export interface HybridBatteryInput {
  /** Heuristic health index, 0-100 % (`analyzeHybridBattery`); NaN = not enough data. */
  healthPercent: number;
  /** The estimate comes from a verified profile/trace. */
  verified: boolean;
}

export interface PrePurchaseInput {
  dtcs?: PrePurchaseDtcs | undefined;
  /** PID 01 ("since DTCs cleared") of the primary ECU. MIL comes from here. */
  readiness?: Readiness | undefined;
  recentClear?: RecentClearAssessment | undefined;
  /** PID 21. */
  distanceWithMilKm?: number | undefined;
  /** undefined = odometers were not read at all. */
  odometers?: OdometerReading[] | undefined;
  /** Mode 06 per ECU; undefined = not read. */
  monitorTests?: EcuMonitorTests[] | undefined;
  /** undefined = not checked (no hybrid profile for this vehicle); "not_applicable" = known non-hybrid. */
  hybridBattery?: HybridBatteryInput | "not_applicable" | undefined;
}

/** An ECU's DTC answer that can be trusted as "these are its codes" (no error, no 7F refusal). */
function usableGroup(g: { error?: string; negativeResponse?: number }): boolean {
  return g.error === undefined && g.negativeResponse === undefined;
}

export type PrePurchaseArea =
  | "dtcs"
  | "mil"
  | "readiness"
  | "recent_clear"
  | "odometer"
  | "monitor_tests"
  | "hybrid_battery";

export const PREPURCHASE_AREAS: readonly PrePurchaseArea[] = [
  "dtcs",
  "mil",
  "readiness",
  "recent_clear",
  "odometer",
  "monitor_tests",
  "hybrid_battery",
];

export type CheckStatus = "ok" | "issue" | "not_checked" | "not_applicable";

/**
 * no_data: nothing was read (request not made, or no ECU answered). not_supported: the vehicle
 * does not support it (e.g. no Mode 06 results, only raw non-CAN records). read_failed: the request
 * failed. single_source: only one odometer, nothing to compare. not_implemented: not available yet.
 * partial: part of the data could not be read (some kinds/ECUs failed, tests not run yet,
 * unverified source). no_profile: no vehicle profile with the signals for this vehicle (hybrid).
 */
export const NOT_CHECKED_REASONS = [
  "no_data",
  "not_supported",
  "read_failed",
  "single_source",
  "not_implemented",
  "partial",
  "no_profile",
] as const;

export type NotCheckedReason = (typeof NOT_CHECKED_REASONS)[number];

export interface PrePurchaseCheck {
  area: PrePurchaseArea;
  status: CheckStatus;
  /** Checked, but only part of the data was available: counts half towards coverage. */
  partial: boolean;
  /** Why it is not checked or partial; null otherwise. */
  reason: NotCheckedReason | null;
}

export type FindingSeverity = "info" | "minor" | "major" | "critical";

export const FINDING_IDS = [
  "mil_on",
  "stored_dtcs",
  "pending_dtcs",
  "permanent_dtcs",
  "recent_clear_likely",
  "recent_clear_possible",
  "readiness_incomplete",
  "driven_with_mil",
  "odometer_mismatch",
  "monitor_tests_failed",
  "monitor_tests_not_completed",
  "hybrid_battery_weak",
] as const;

export type FindingId = (typeof FINDING_IDS)[number];

export type EvidenceValue = number | string | boolean | string[];

export interface PrePurchaseFinding {
  id: FindingId;
  area: PrePurchaseArea;
  severity: FindingSeverity;
  /** i18n key of the explanation (`prepurchase.findings.<id>`); evidence values interpolate into it. */
  textKey: string;
  /** Points taken off the score. */
  penalty: number;
  evidence: Record<string, EvidenceValue>;
  /** Thresholds/penalties are heuristics; show them as estimates. */
  heuristic: true;
}

export type ScoreBand = "good" | "fair" | "poor" | "bad" | "insufficient_data";
export type Confidence = "high" | "medium" | "low";

export interface PrePurchaseAssessment {
  /** 0-100, higher is better. Read together with `confidence`. */
  score: number;
  band: ScoreBand;
  confidence: Confidence;
  /** Weighted share (0-1) of applicable areas that were checked; partial checks count half. */
  coverage: number;
  /** Sorted: most severe first, then the largest penalty. */
  findings: PrePurchaseFinding[];
  /** One entry per area, in `PREPURCHASE_AREAS` order. */
  checks: PrePurchaseCheck[];
  /** Areas with status `not_checked`. */
  notChecked: PrePurchaseArea[];
  odometer: OdometerConsistency;
  heuristic: true;
}

export interface PrePurchaseThresholds {
  /** Coverage weight per area. */
  weights: Record<PrePurchaseArea, number>;
  milOn: number;
  storedFirst: number;
  storedEach: number;
  storedMax: number;
  pendingEach: number;
  pendingMax: number;
  permanent: number;
  recentClearLikely: number;
  recentClearPossible: number;
  readinessEach: number;
  readinessMax: number;
  drivenWithMil: number;
  odometerMismatch: number;
  /** When an unverified source (profile signal) takes part in the mismatch. */
  odometerMismatchUnverified: number;
  monitorFailedEach: number;
  monitorFailedMax: number;
  /** Health below this is "weak" (minor). */
  hybridWeakPercent: number;
  /** Health below this is "poor" (major). */
  hybridPoorPercent: number;
  hybridWeak: number;
  hybridPoor: number;
  /** A critical finding caps the score at this value. */
  criticalScoreCap: number;
  bandGood: number;
  bandFair: number;
  bandPoor: number;
  confidenceHigh: number;
  confidenceMedium: number;
  odometer: OdometerThresholds;
}

/** Heuristic defaults, not from a standard. Needs a mechanic's review and real-vehicle traces. */
export const DEFAULT_PREPURCHASE_THRESHOLDS: PrePurchaseThresholds = {
  weights: {
    dtcs: 3,
    mil: 1,
    readiness: 1,
    recent_clear: 2,
    odometer: 2,
    monitor_tests: 1,
    hybrid_battery: 1,
  },
  milOn: 25,
  storedFirst: 10,
  storedEach: 5,
  storedMax: 30,
  pendingEach: 5,
  pendingMax: 15,
  permanent: 15,
  recentClearLikely: 25,
  recentClearPossible: 10,
  readinessEach: 3,
  readinessMax: 10,
  drivenWithMil: 10,
  odometerMismatch: 40,
  odometerMismatchUnverified: 20,
  monitorFailedEach: 5,
  monitorFailedMax: 15,
  hybridWeakPercent: 85,
  hybridPoorPercent: 70,
  hybridWeak: 10,
  hybridPoor: 30,
  criticalScoreCap: 50,
  bandGood: 80,
  bandFair: 60,
  bandPoor: 40,
  confidenceHigh: 0.8,
  confidenceMedium: 0.5,
  odometer: DEFAULT_ODOMETER_THRESHOLDS,
};

const SEVERITY_RANK: Record<FindingSeverity, number> = { info: 0, minor: 1, major: 2, critical: 3 };

function codesOf(groups: EcuDtcs[]): string[] {
  return [...new Set(groups.flatMap((g) => g.dtcs))].sort();
}

/** Combines everything the pre-purchase check read into findings, coverage and a score. */
export function assessPrePurchase(
  input: PrePurchaseInput,
  thresholds: Partial<PrePurchaseThresholds> = {},
): PrePurchaseAssessment {
  const t: PrePurchaseThresholds = {
    ...DEFAULT_PREPURCHASE_THRESHOLDS,
    ...thresholds,
    weights: { ...DEFAULT_PREPURCHASE_THRESHOLDS.weights, ...thresholds.weights },
    odometer: { ...DEFAULT_PREPURCHASE_THRESHOLDS.odometer, ...thresholds.odometer },
  };
  const findings: PrePurchaseFinding[] = [];
  const checks = new Map<PrePurchaseArea, PrePurchaseCheck>();

  const finding = (
    id: FindingId,
    area: PrePurchaseArea,
    severity: FindingSeverity,
    penalty: number,
    evidence: Record<string, EvidenceValue>,
  ) => {
    findings.push({
      id,
      area,
      severity,
      textKey: `prepurchase.findings.${id}`,
      penalty,
      evidence,
      heuristic: true,
    });
  };
  const checked = (area: PrePurchaseArea, partialReason: NotCheckedReason | null = null) => {
    const hasIssue = findings.some((f) => f.area === area && f.severity !== "info");
    checks.set(area, {
      area,
      status: hasIssue ? "issue" : "ok",
      partial: partialReason !== null,
      reason: partialReason,
    });
  };
  const notChecked = (area: PrePurchaseArea, reason: NotCheckedReason) => {
    checks.set(area, { area, status: "not_checked", partial: false, reason });
  };

  // -- DTCs (stored is the essential part) --------------------------------------------------
  const dtcs = input.dtcs;
  if (!dtcs) notChecked("dtcs", "no_data");
  else if (dtcs.stored === null) notChecked("dtcs", "read_failed");
  else if (dtcs.stored.length === 0) notChecked("dtcs", "no_data");
  else if (!dtcs.stored.some(usableGroup)) notChecked("dtcs", "read_failed");
  else {
    const stored = codesOf(dtcs.stored);
    if (stored.length > 0) {
      const penalty = Math.min(t.storedMax, t.storedFirst + t.storedEach * (stored.length - 1));
      finding("stored_dtcs", "dtcs", "major", penalty, { count: stored.length, codes: stored });
    }
    const pending = dtcs.pending ? codesOf(dtcs.pending) : [];
    if (pending.length > 0) {
      const penalty = Math.min(t.pendingMax, t.pendingEach * pending.length);
      finding("pending_dtcs", "dtcs", "minor", penalty, { count: pending.length, codes: pending });
    }
    const permanent = dtcs.permanent ? codesOf(dtcs.permanent) : [];
    if (permanent.length > 0) {
      finding("permanent_dtcs", "dtcs", "major", t.permanent, {
        count: permanent.length,
        codes: permanent,
      });
    }
    const missingKind =
      dtcs.pending === null ||
      dtcs.permanent === null ||
      dtcs.pending.length === 0 ||
      dtcs.permanent.length === 0;
    const ecuError = [dtcs.stored, dtcs.pending ?? [], dtcs.permanent ?? []].some((kind) =>
      kind.some((g) => !usableGroup(g)),
    );
    checked("dtcs", missingKind || ecuError ? "partial" : null);
  }

  // -- MIL and readiness (PID 01 since clear) -----------------------------------------------
  const readiness = input.readiness?.source === "since_clear" ? input.readiness : undefined;
  const mil = readiness?.mil;
  if (mil === undefined) notChecked("mil", "no_data");
  else {
    if (mil) {
      finding(
        "mil_on",
        "mil",
        "major",
        t.milOn,
        input.distanceWithMilKm !== undefined ? { distanceWithMilKm: input.distanceWithMilKm } : {},
      );
    } else if (input.distanceWithMilKm !== undefined && input.distanceWithMilKm > 0) {
      // The MIL was on for some distance since the last clear, then went off by itself.
      finding("driven_with_mil", "mil", "minor", t.drivenWithMil, { km: input.distanceWithMilKm });
    }
    checked("mil");
  }

  if (!readiness) notChecked("readiness", "no_data");
  else {
    const supported = readiness.monitors.filter((m) => m.supported);
    const incomplete = supported.filter((m) => m.complete === false).map((m) => m.key);
    if (supported.length === 0) notChecked("readiness", "not_supported");
    else {
      if (incomplete.length > 0) {
        finding(
          "readiness_incomplete",
          "readiness",
          "minor",
          Math.min(t.readinessMax, t.readinessEach * incomplete.length),
          { count: incomplete.length, supported: supported.length, monitors: incomplete },
        );
      }
      checked("readiness");
    }
  }

  // -- Recently cleared ---------------------------------------------------------------------
  const recent = input.recentClear;
  if (!recent || recent.verdict === "unknown") notChecked("recent_clear", "no_data");
  else {
    const reasons = recent.reasons.map((r) => r.code);
    if (recent.verdict === "likely") {
      finding("recent_clear_likely", "recent_clear", "major", t.recentClearLikely, { reasons });
    } else if (recent.verdict === "possible") {
      finding("recent_clear_possible", "recent_clear", "minor", t.recentClearPossible, { reasons });
    }
    checked("recent_clear");
  }

  // -- Odometer across modules --------------------------------------------------------------
  const odometer = checkOdometerConsistency(input.odometers ?? [], t.odometer);
  if (odometer.status === "no_data") notChecked("odometer", "no_data");
  else if (odometer.status === "single_source") notChecked("odometer", "single_source");
  else {
    if (odometer.status === "mismatch") {
      finding(
        "odometer_mismatch",
        "odometer",
        odometer.usesUnverified ? "major" : "critical",
        odometer.usesUnverified ? t.odometerMismatchUnverified : t.odometerMismatch,
        {
          minKm: odometer.minKm ?? 0,
          maxKm: odometer.maxKm ?? 0,
          spreadKm: odometer.spreadKm ?? 0,
          toleranceKm: Math.round(odometer.toleranceKm ?? 0),
          unverifiedSource: odometer.usesUnverified,
        },
      );
    }
    checked("odometer", odometer.usesUnverified ? "partial" : null);
  }

  // -- Mode 06 ------------------------------------------------------------------------------
  const tests = input.monitorTests;
  if (tests === undefined) notChecked("monitor_tests", "no_data");
  else {
    const all = tests.flatMap((e) => e.tests);
    if (all.length === 0) notChecked("monitor_tests", tests.length === 0 ? "no_data" : "not_supported");
    else {
      const ran = all.filter((r) => !r.likelyNotCompleted);
      const failed = ran.filter((r) => !r.passed);
      if (failed.length > 0) {
        finding(
          "monitor_tests_failed",
          "monitor_tests",
          "minor",
          Math.min(t.monitorFailedMax, t.monitorFailedEach * failed.length),
          { count: failed.length, tests: failed.map((r) => `${r.monitor.key}/${r.test.key}`) },
        );
      }
      const notRun = all.length - ran.length;
      if (notRun > 0) {
        finding("monitor_tests_not_completed", "monitor_tests", "info", 0, {
          count: notRun,
          total: all.length,
        });
      }
      if (ran.length === 0) notChecked("monitor_tests", "partial");
      else checked("monitor_tests", notRun > 0 ? "partial" : null);
    }
  }

  // -- Hybrid battery (P2-04) ----------------------------------------------------------------
  const hybrid = input.hybridBattery;
  if (hybrid === "not_applicable") {
    checks.set("hybrid_battery", {
      area: "hybrid_battery",
      status: "not_applicable",
      partial: false,
      reason: null,
    });
  } else if (hybrid === undefined) notChecked("hybrid_battery", "no_profile");
  else if (!Number.isFinite(hybrid.healthPercent)) notChecked("hybrid_battery", "no_data");
  else {
    const health = Math.round(hybrid.healthPercent);
    if (health < t.hybridPoorPercent) {
      finding("hybrid_battery_weak", "hybrid_battery", "major", t.hybridPoor, { healthPercent: health });
    } else if (health < t.hybridWeakPercent) {
      finding("hybrid_battery_weak", "hybrid_battery", "minor", t.hybridWeak, { healthPercent: health });
    }
    checked("hybrid_battery", hybrid.verified ? null : "partial");
  }

  // -- Coverage, score, band ----------------------------------------------------------------
  const ordered = PREPURCHASE_AREAS.map((a) => checks.get(a)).filter(
    (c): c is PrePurchaseCheck => c !== undefined,
  );
  let total = 0;
  let covered = 0;
  for (const c of ordered) {
    if (c.status === "not_applicable") continue;
    const w = t.weights[c.area];
    total += w;
    if (c.status !== "not_checked") covered += c.partial ? w / 2 : w;
  }
  const rawCoverage = total > 0 ? covered / total : 0;
  const confidence: Confidence =
    rawCoverage >= t.confidenceHigh ? "high" : rawCoverage >= t.confidenceMedium ? "medium" : "low";
  const coverage = Math.round(rawCoverage * 100) / 100;

  let score = 100 - findings.reduce((n, f) => n + f.penalty, 0);
  if (findings.some((f) => f.severity === "critical")) score = Math.min(score, t.criticalScoreCap);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const dtcsChecked = checks.get("dtcs")?.status !== "not_checked";
  let band: ScoreBand;
  if (confidence === "low" || !dtcsChecked) band = "insufficient_data";
  else if (score >= t.bandGood) band = "good";
  else if (score >= t.bandFair) band = "fair";
  else if (score >= t.bandPoor) band = "poor";
  else band = "bad";

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.penalty - a.penalty);

  return {
    score,
    band,
    confidence,
    coverage,
    findings,
    checks: ordered,
    notChecked: ordered.filter((c) => c.status === "not_checked").map((c) => c.area),
    odometer,
    heuristic: true,
  };
}
