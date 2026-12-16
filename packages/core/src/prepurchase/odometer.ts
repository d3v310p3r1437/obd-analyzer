// Odometer consistency across modules for the pre-purchase check (P2-06).
// A rolled-back instrument cluster often still disagrees with the odometer kept by other modules
// (engine ECU via PID A6, body/ABS modules via manufacturer DIDs from a vehicle profile).

/** Source id of the standard Mode 01 PID A6 odometer. */
export const ODOMETER_SOURCE_PID_A6 = "obd_pid_a6";

export interface OdometerReading {
  /** `obd_pid_a6` for the standard PID, `profile:<signal id>` for a vehicle-profile signal. */
  source: string;
  ecu: string;
  km: number;
  /**
   * PID A6: true (SAE J1979 formula). Profile signals: the signal's own `verified` flag; an
   * unverified decode can be wrong and so weakens a mismatch finding.
   */
  verified: boolean;
}

export interface OdometerThresholds {
  /** Absolute tolerance between the lowest and highest reading. */
  toleranceKm: number;
  /** Relative tolerance, percent of the highest reading; the larger of the two applies. */
  tolerancePercent: number;
  /** Readings above this are treated as invalid (garbage / unsupported marker). */
  maxPlausibleKm: number;
}

/**
 * Heuristic defaults, not from a standard: modules store the odometer at different resolutions
 * and update it at different times. Tune with real-vehicle traces (P0-08).
 */
export const DEFAULT_ODOMETER_THRESHOLDS: OdometerThresholds = {
  toleranceKm: 50,
  tolerancePercent: 1,
  maxPlausibleKm: 2_000_000,
};

export type OdometerStatus = "consistent" | "mismatch" | "single_source" | "no_data";

export interface OdometerConsistency {
  status: OdometerStatus;
  /** Plausible readings, sorted by ECU then source. */
  readings: OdometerReading[];
  /**
   * Readings left out of the comparison: not finite, negative, above `maxPlausibleKm`, or exactly 0
   * (many modules report 0 when they do not keep an odometer).
   */
  invalid: OdometerReading[];
  /** null unless at least two plausible readings exist. */
  minKm: number | null;
  maxKm: number | null;
  spreadKm: number | null;
  toleranceKm: number | null;
  /** A reading from an unverified source took part in the comparison. */
  usesUnverified: boolean;
  heuristic: true;
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/** Compares odometer readings from different modules/sources. Pure. */
export function checkOdometerConsistency(
  readings: readonly OdometerReading[],
  thresholds: Partial<OdometerThresholds> = {},
): OdometerConsistency {
  const t = { ...DEFAULT_ODOMETER_THRESHOLDS, ...thresholds };
  const valid: OdometerReading[] = [];
  const invalid: OdometerReading[] = [];
  for (const r of readings) {
    const plausible = Number.isFinite(r.km) && r.km > 0 && r.km <= t.maxPlausibleKm;
    (plausible ? valid : invalid).push(r);
  }
  valid.sort((a, b) => compareEcu(a.ecu, b.ecu) || a.source.localeCompare(b.source));

  const base = {
    readings: valid,
    invalid,
    usesUnverified: valid.length >= 2 && valid.some((r) => !r.verified),
    heuristic: true as const,
  };
  if (valid.length < 2) {
    return {
      ...base,
      status: valid.length === 0 ? "no_data" : "single_source",
      minKm: null,
      maxKm: null,
      spreadKm: null,
      toleranceKm: null,
    };
  }
  const kms = valid.map((r) => r.km);
  const minKm = Math.min(...kms);
  const maxKm = Math.max(...kms);
  const spreadKm = Math.round((maxKm - minKm) * 10) / 10;
  const toleranceKm = Math.max(t.toleranceKm, (maxKm * t.tolerancePercent) / 100);
  return {
    ...base,
    status: spreadKm > toleranceKm ? "mismatch" : "consistent",
    minKm,
    maxKm,
    spreadKm,
    toleranceKm,
  };
}
