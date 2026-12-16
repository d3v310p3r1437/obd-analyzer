// Hybrid (HV) battery analysis (P2-04): block voltage balance, internal resistance and temperature
// spread → findings and a heuristic 0-100 health index. Pure functions, no I/O.
//
// The health index is NOT a measured capacity (Ah) SOH. It estimates pack condition from how evenly
// the blocks behave, which is what a reading at a workshop can show. Every threshold and penalty
// here is a heuristic (community practice for Toyota NiMH packs, no real-vehicle traces yet — P0-08)
// and must be tuned against traces and a mechanic's review (OWNER-ACTIONS §4).

export type HybridBatteryChemistry = "nimh" | "liion" | "unknown";

/** One snapshot of the HV battery, read by the caller from vehicle-profile signals. */
export interface HybridBatteryReading {
  /** Block (module group) voltages in pack order, V. */
  blockVoltages: readonly number[];
  /** Block count the profile expects; a different number of values is flagged. */
  expectedBlocks?: number | undefined;
  /** Pack current, A (sign does not matter). undefined = unknown. */
  currentA?: number | undefined;
  /** State of charge reported by the battery ECU, %. */
  socPercent?: number | undefined;
  /** Battery temperature sensors, °C. */
  temperaturesC?: readonly number[] | undefined;
  /** Per-block internal resistance, mΩ (some Toyota ECUs report it). */
  internalResistancesMohm?: readonly number[] | undefined;
  chemistry?: HybridBatteryChemistry | undefined;
  /** Every value came from `verified: true` profile signals. */
  verified: boolean;
  /** Provenance, e.g. `profile:<profile id>` or `demo`. */
  source: string;
}

/** rest: |current| ≤ restCurrentA; load: above it; unknown: no current reading. */
export type HybridLoadCondition = "rest" | "load" | "unknown";

export type HybridBand = "good" | "fair" | "poor" | "bad" | "insufficient_data";
export type HybridConfidence = "high" | "medium" | "low";
export type HybridSeverity = "info" | "minor" | "major";

export const HYBRID_FINDING_IDS = [
  "block_spread_high",
  "weak_blocks",
  "high_blocks",
  "resistance_spread_high",
  "temperature_spread_high",
  "temperature_high",
  "block_count_mismatch",
  "invalid_values",
  "conditions_unknown",
  "soc_out_of_range",
  "unverified_profile",
] as const;

export type HybridFindingId = (typeof HYBRID_FINDING_IDS)[number];

export interface HybridFinding {
  id: HybridFindingId;
  severity: HybridSeverity;
  /** i18n key: `hybrid.findings.<id>`; evidence values interpolate into it. */
  textKey: string;
  /** Points taken off the health index. */
  penalty: number;
  evidence: Record<string, number | string | number[]>;
}

export interface HybridBlock {
  /** 1-based position in the pack, as service manuals count blocks. */
  index: number;
  voltage: number;
  /** voltage − median of all valid blocks, V. */
  deltaV: number;
  /** Internal resistance, mΩ, when reported. */
  resistanceMohm?: number;
  status: "ok" | "weak" | "high" | "invalid";
}

export interface HybridStats {
  count: number;
  minV: number;
  maxV: number;
  medianV: number;
  meanV: number;
  /** max − min, V. */
  spreadV: number;
  /** Population standard deviation, V. */
  stdDevV: number;
  totalV: number;
}

export interface HybridBatteryAnalysis {
  /** Heuristic health index 0-100; null when there is not enough data. */
  healthPercent: number | null;
  band: HybridBand;
  confidence: HybridConfidence;
  condition: HybridLoadCondition;
  /** Spread limits used for this condition (V). */
  spreadLimits: { good: number; fair: number; poor: number };
  /** null when fewer than 2 valid blocks. */
  stats: HybridStats | null;
  blocks: HybridBlock[];
  temperature: { minC: number; maxC: number; spreadC: number } | null;
  resistance: { minMohm: number; maxMohm: number; medianMohm: number; ratio: number } | null;
  /** Most severe first, then the largest penalty. */
  findings: HybridFinding[];
  verified: boolean;
  source: string;
  heuristic: true;
}

export interface HybridThresholds {
  /** |current| at or below this counts as rest, A. */
  restCurrentA: number;
  /** Block voltage spread (max − min) at rest, V: ≤ good is fine, then fair, poor, bad. */
  spreadGoodV: number;
  spreadFairV: number;
  spreadPoorV: number;
  /** Spread limits are multiplied by this under load or when the load is unknown. */
  loadFactor: number;
  /** A block this far below (above) the median is weak (high), V at rest; scaled by loadFactor. */
  weakDeltaV: number;
  /** Plausible block voltage range, V; values outside are dropped as invalid. */
  minBlockV: number;
  maxBlockV: number;
  /** Resistance ratio max/median: ≤ good is fine, ≥ poor is the full penalty. */
  resistanceGoodRatio: number;
  resistancePoorRatio: number;
  /** A block whose resistance is this many times the median is marked weak. */
  resistanceWeakRatio: number;
  temperatureSpreadMinorC: number;
  temperatureSpreadMajorC: number;
  temperatureHighC: number;
  /** Readings outside this SOC window balance less well; info only. */
  socLowPercent: number;
  socHighPercent: number;
  /** Health index band edges. */
  goodPercent: number;
  fairPercent: number;
  poorPercent: number;
  /** Maximum penalties. */
  spreadMaxPenalty: number;
  /** Penalty for the first weak block (on top of the spread), then each further one. */
  weakFirst: number;
  extraWeakEach: number;
  extraWeakMax: number;
  resistanceMaxPenalty: number;
  temperatureMaxPenalty: number;
}

/** All values are heuristics (see the header comment). */
export const DEFAULT_HYBRID_THRESHOLDS: HybridThresholds = {
  restCurrentA: 5,
  spreadGoodV: 0.3,
  spreadFairV: 0.6,
  spreadPoorV: 1.0,
  loadFactor: 1.5,
  weakDeltaV: 0.3,
  minBlockV: 1,
  maxBlockV: 60,
  resistanceGoodRatio: 1.2,
  resistancePoorRatio: 2,
  resistanceWeakRatio: 1.5,
  temperatureSpreadMinorC: 5,
  temperatureSpreadMajorC: 10,
  temperatureHighC: 50,
  socLowPercent: 40,
  socHighPercent: 80,
  goodPercent: 85,
  fairPercent: 70,
  poorPercent: 50,
  spreadMaxPenalty: 70,
  weakFirst: 10,
  extraWeakEach: 3,
  extraWeakMax: 15,
  resistanceMaxPenalty: 25,
  temperatureMaxPenalty: 10,
};

const SEVERITY_ORDER: Record<HybridSeverity, number> = { major: 0, minor: 1, info: 2 };

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function median(sorted: readonly number[]): number {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const a = sorted[mid] ?? Number.NaN;
  if (n % 2 === 1) return a;
  return ((sorted[mid - 1] ?? Number.NaN) + a) / 2;
}

/** Linear interpolation through (x, y) points sorted by x; flat outside. */
function piecewise(x: number, points: readonly (readonly [number, number])[]): number {
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined) return 0;
  if (x <= first[0]) return first[1];
  if (x >= last[0]) return last[1];
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1];
    const q = points[i];
    if (p === undefined || q === undefined) continue;
    if (x <= q[0]) return p[1] + ((x - p[0]) / (q[0] - p[0])) * (q[1] - p[1]);
  }
  return last[1];
}

function finiteList(values: readonly number[] | undefined): number[] {
  return (values ?? []).filter((v) => Number.isFinite(v));
}

/** Picks the load condition from the pack current. */
export function hybridLoadCondition(
  currentA: number | undefined,
  thresholds: Pick<HybridThresholds, "restCurrentA"> = DEFAULT_HYBRID_THRESHOLDS,
): HybridLoadCondition {
  if (currentA === undefined || !Number.isFinite(currentA)) return "unknown";
  return Math.abs(currentA) <= thresholds.restCurrentA ? "rest" : "load";
}

function bandFor(health: number, t: HybridThresholds): HybridBand {
  if (health >= t.goodPercent) return "good";
  if (health >= t.fairPercent) return "fair";
  if (health >= t.poorPercent) return "poor";
  return "bad";
}

/**
 * Analyzes one HV battery snapshot. Invalid values (non-finite or outside the plausible block
 * range) are dropped and reported, never treated as a healthy block. With fewer than two valid
 * blocks the result is `insufficient_data` and `healthPercent` is null.
 */
export function analyzeHybridBattery(
  reading: HybridBatteryReading,
  overrides: Partial<HybridThresholds> = {},
): HybridBatteryAnalysis {
  const t: HybridThresholds = { ...DEFAULT_HYBRID_THRESHOLDS, ...overrides };
  const findings: HybridFinding[] = [];
  const add = (
    id: HybridFindingId,
    severity: HybridSeverity,
    penalty: number,
    evidence: HybridFinding["evidence"],
  ) => {
    findings.push({ id, severity, textKey: `hybrid.findings.${id}`, penalty: round(penalty, 1), evidence });
  };

  const condition = hybridLoadCondition(reading.currentA, t);
  const factor = condition === "rest" ? 1 : t.loadFactor;
  const spreadLimits = {
    good: round(t.spreadGoodV * factor, 3),
    fair: round(t.spreadFairV * factor, 3),
    poor: round(t.spreadPoorV * factor, 3),
  };
  const weakDelta = t.weakDeltaV * factor;

  // -- Blocks ------------------------------------------------------------------------------
  const resistances = reading.internalResistancesMohm;
  const resistanceAligned = resistances !== undefined && resistances.length === reading.blockVoltages.length;
  const invalid: number[] = [];
  const valid: number[] = [];
  reading.blockVoltages.forEach((v, i) => {
    if (Number.isFinite(v) && v >= t.minBlockV && v <= t.maxBlockV) valid.push(v);
    else invalid.push(i + 1);
  });

  if (invalid.length > 0) add("invalid_values", "info", 0, { blocks: invalid });
  if (reading.expectedBlocks !== undefined && reading.expectedBlocks !== reading.blockVoltages.length) {
    add("block_count_mismatch", "info", 0, {
      expected: reading.expectedBlocks,
      actual: reading.blockVoltages.length,
    });
  }
  if (!reading.verified) add("unverified_profile", "info", 0, {});
  if (condition === "unknown") add("conditions_unknown", "info", 0, {});
  const soc = reading.socPercent;
  if (soc !== undefined && Number.isFinite(soc) && (soc < t.socLowPercent || soc > t.socHighPercent)) {
    add("soc_out_of_range", "info", 0, { socPercent: Math.round(soc) });
  }

  // -- Temperature (independent of block data) ----------------------------------------------
  const temps = finiteList(reading.temperaturesC);
  let temperature: HybridBatteryAnalysis["temperature"] = null;
  let temperaturePenalty = 0;
  if (temps.length > 0) {
    const minC = Math.min(...temps);
    const maxC = Math.max(...temps);
    const spreadC = round(maxC - minC, 1);
    temperature = { minC: round(minC, 1), maxC: round(maxC, 1), spreadC };
    if (spreadC > t.temperatureSpreadMinorC) {
      temperaturePenalty = piecewise(spreadC, [
        [t.temperatureSpreadMinorC, 0],
        [t.temperatureSpreadMajorC, t.temperatureMaxPenalty],
      ]);
      add(
        "temperature_spread_high",
        spreadC > t.temperatureSpreadMajorC ? "major" : "minor",
        temperaturePenalty,
        { spreadC, minC: temperature.minC, maxC: temperature.maxC },
      );
    }
    if (maxC > t.temperatureHighC) add("temperature_high", "major", 0, { maxC: temperature.maxC });
  }

  const sortedValid = [...valid].sort((a, b) => a - b);
  const blocksBase = (medianV: number): HybridBlock[] =>
    reading.blockVoltages.map((v, i) => {
      const r = resistanceAligned ? resistances[i] : undefined;
      const block: HybridBlock = {
        index: i + 1,
        voltage: Number.isFinite(v) ? round(v, 3) : Number.NaN,
        deltaV: invalid.includes(i + 1) ? Number.NaN : round(v - medianV, 3),
        status: invalid.includes(i + 1) ? "invalid" : "ok",
      };
      if (r !== undefined && Number.isFinite(r)) block.resistanceMohm = round(r, 2);
      return block;
    });

  if (valid.length < 2) {
    return {
      healthPercent: null,
      band: "insufficient_data",
      confidence: "low",
      condition,
      spreadLimits,
      stats: null,
      blocks: blocksBase(Number.NaN),
      temperature,
      resistance: null,
      findings: sortFindings(findings),
      verified: reading.verified,
      source: reading.source,
      heuristic: true,
    };
  }

  const minV = sortedValid[0] ?? Number.NaN;
  const maxV = sortedValid[sortedValid.length - 1] ?? Number.NaN;
  const medianV = median(sortedValid);
  const totalV = valid.reduce((s, v) => s + v, 0);
  const meanV = totalV / valid.length;
  const variance = valid.reduce((s, v) => s + (v - meanV) ** 2, 0) / valid.length;
  const stats: HybridStats = {
    count: valid.length,
    minV: round(minV, 3),
    maxV: round(maxV, 3),
    medianV: round(medianV, 3),
    meanV: round(meanV, 3),
    spreadV: round(maxV - minV, 3),
    stdDevV: round(Math.sqrt(variance), 3),
    totalV: round(totalV, 2),
  };

  const blocks = blocksBase(medianV);
  for (const b of blocks) {
    if (b.status === "invalid") continue;
    if (b.deltaV <= -weakDelta) b.status = "weak";
    else if (b.deltaV >= weakDelta) b.status = "high";
  }

  // -- Internal resistance -----------------------------------------------------------------
  let resistance: HybridBatteryAnalysis["resistance"] = null;
  let resistancePenalty = 0;
  const irs = resistanceAligned ? finiteList(resistances).filter((r) => r > 0) : [];
  if (irs.length >= 2) {
    const sortedIr = [...irs].sort((a, b) => a - b);
    const medianIr = median(sortedIr);
    const maxIr = sortedIr[sortedIr.length - 1] ?? Number.NaN;
    const ratio = round(maxIr / medianIr, 2);
    resistance = {
      minMohm: round(sortedIr[0] ?? Number.NaN, 2),
      maxMohm: round(maxIr, 2),
      medianMohm: round(medianIr, 2),
      ratio,
    };
    const highIr: number[] = [];
    for (const b of blocks) {
      if (b.resistanceMohm !== undefined && b.resistanceMohm >= medianIr * t.resistanceWeakRatio) {
        highIr.push(b.index);
        if (b.status === "ok") b.status = "weak";
      }
    }
    if (ratio > t.resistanceGoodRatio) {
      resistancePenalty = piecewise(ratio, [
        [t.resistanceGoodRatio, 0],
        [t.resistancePoorRatio, t.resistanceMaxPenalty],
      ]);
      add("resistance_spread_high", ratio >= t.resistanceWeakRatio ? "major" : "minor", resistancePenalty, {
        ratio,
        medianMohm: resistance.medianMohm,
        maxMohm: resistance.maxMohm,
        blocks: highIr,
      });
    }
  }

  // -- Voltage balance -----------------------------------------------------------------------
  const spreadPenalty = piecewise(stats.spreadV, [
    [spreadLimits.good, 0],
    [spreadLimits.fair, 20],
    [spreadLimits.poor, 40],
    [spreadLimits.poor * 2, t.spreadMaxPenalty],
  ]);
  if (stats.spreadV > spreadLimits.good) {
    add("block_spread_high", stats.spreadV > spreadLimits.fair ? "major" : "minor", spreadPenalty, {
      spreadV: stats.spreadV,
      limitV: spreadLimits.good,
      minV: stats.minV,
      maxV: stats.maxV,
    });
  }
  const weak = blocks.filter((b) => b.status === "weak" && b.deltaV <= -weakDelta).map((b) => b.index);
  const high = blocks.filter((b) => b.status === "high").map((b) => b.index);
  let weakPenalty = 0;
  if (weak.length > 0) {
    // On top of the spread: a block clearly off the median is the usual first sign of a failing pack.
    weakPenalty = t.weakFirst + Math.min(t.extraWeakMax, (weak.length - 1) * t.extraWeakEach);
    add("weak_blocks", weak.length > 1 ? "major" : "minor", weakPenalty, {
      blocks: weak,
      count: weak.length,
      deltaV: round(weakDelta, 3),
    });
  }
  if (high.length > 0) add("high_blocks", "info", 0, { blocks: high, count: high.length });

  const healthPercent = Math.max(
    0,
    Math.min(100, Math.round(100 - spreadPenalty - weakPenalty - resistancePenalty - temperaturePenalty)),
  );

  // -- Confidence ----------------------------------------------------------------------------
  const countMismatch = findings.some((f) => f.id === "block_count_mismatch");
  let confidence: HybridConfidence = reading.verified ? "high" : "medium";
  if (condition === "unknown" || invalid.length > 0 || countMismatch) confidence = "low";

  return {
    healthPercent,
    band: bandFor(healthPercent, t),
    confidence,
    condition,
    spreadLimits,
    stats,
    blocks,
    temperature,
    resistance,
    findings: sortFindings(findings),
    verified: reading.verified,
    source: reading.source,
    heuristic: true,
  };
}

function sortFindings(findings: HybridFinding[]): HybridFinding[] {
  return findings.sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.penalty - a.penalty,
  );
}

/**
 * The pre-purchase check's hybrid input (P2-06). The estimate counts as verified only when the
 * profile was verified and the reading conditions were clear (confidence high).
 * Returns undefined when there was not enough data, so the area shows as not checked.
 */
export function hybridPrePurchaseInput(
  analysis: HybridBatteryAnalysis,
): { healthPercent: number; verified: boolean } | undefined {
  if (analysis.healthPercent === null) return undefined;
  return { healthPercent: analysis.healthPercent, verified: analysis.confidence === "high" };
}
