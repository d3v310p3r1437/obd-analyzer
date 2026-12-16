// Pre-purchase check flow (P2-06): read-only requests through DiagnosticSession, then assess.
// No DTC clear, no UDS writes. Callers must only run it with the ignition on (CLAUDE.md rule 4);
// the app gates every request on the user's ignition-on confirmation.

import { ElmError } from "../elm/errors.js";
import {
  analyzeHybridBattery,
  hybridPrePurchaseInput,
  type HybridBatteryAnalysis,
  type HybridBatteryReading,
} from "../hybrid/battery.js";
import type { DecodedPid } from "../obd2/pids.js";
import type { MonitorTestsReport, StepError, VehicleScan } from "../session/session.js";
import { TransportAbortError } from "../transport/errors.js";
import type { AbortSignalLike } from "../util/env.js";
import {
  assessPrePurchase,
  type HybridBatteryInput,
  type PrePurchaseAssessment,
  type PrePurchaseDtcs,
  type PrePurchaseThresholds,
} from "./assess.js";
import { ODOMETER_SOURCE_PID_A6, type OdometerReading } from "./odometer.js";

const PID_ODOMETER = 0xa6;

/** The read-only part of `DiagnosticSession` the flow uses (kept narrow for tests). */
export interface PrePurchaseSession {
  scanVehicle(opts?: { signal?: AbortSignalLike }): Promise<VehicleScan>;
  readPidPerEcu(
    pid: number,
    opts?: { signal?: AbortSignalLike },
  ): Promise<{ ecu: string; pid: DecodedPid }[]>;
  readMonitorTests(opts?: { signal?: AbortSignalLike }): Promise<MonitorTestsReport>;
}

/**
 * An extra odometer source, e.g. a vehicle-profile signal read over UDS 0x22 by the caller.
 * `read` must only send read-only requests; it returns km, or null when the module did not answer.
 */
export interface OdometerReader {
  /** `profile:<signal id>`. */
  source: string;
  ecu: string;
  /** The profile signal's `verified` flag. */
  verified: boolean;
  read(opts: { signal?: AbortSignalLike }): Promise<number | null>;
}

/**
 * Reads the HV battery snapshot from vehicle-profile signals (P2-04), e.g. Toyota 0x21 block
 * voltages. `read` must only send read-only requests; null = the battery ECU did not answer.
 */
export interface HybridBatteryReader {
  read(opts: { signal?: AbortSignalLike }): Promise<HybridBatteryReading | null>;
}

export type PrePurchaseStep = "scan" | "odometer" | "monitor_tests" | "hybrid_battery" | "assess";

export const PREPURCHASE_STEPS: readonly PrePurchaseStep[] = [
  "scan",
  "odometer",
  "monitor_tests",
  "hybrid_battery",
  "assess",
];

export interface PrePurchaseOptions {
  signal?: AbortSignalLike;
  /** Called when a step starts. */
  onProgress?: (step: PrePurchaseStep) => void;
  odometerReaders?: OdometerReader[];
  /** Default true. */
  readMonitorTests?: boolean;
  /**
   * Hybrid battery input given directly ("not_applicable" for a known non-hybrid). Takes precedence
   * over `hybridBatteryReader`.
   */
  hybridBattery?: HybridBatteryInput | "not_applicable";
  /** Reads and analyzes the HV battery (P2-04) when the vehicle's profile has the signals. */
  hybridBatteryReader?: HybridBatteryReader;
  thresholds?: Partial<PrePurchaseThresholds>;
}

export interface PrePurchaseReport {
  scan: VehicleScan;
  odometers: OdometerReading[];
  /** null when Mode 06 was not read. */
  monitorTests: MonitorTestsReport | null;
  /** null when no hybrid reader ran or the battery ECU did not answer. */
  hybridBattery: HybridBatteryAnalysis | null;
  assessment: PrePurchaseAssessment;
  /** Every failed step (scan, odometer sources, Mode 06); the other steps still ran. */
  errors: StepError[];
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

function stepError(step: string, e: unknown): StepError {
  const code = e instanceof ElmError ? e.code : e instanceof Error ? e.name : "ERROR";
  return { step, code, message: e instanceof Error ? e.message : String(e) };
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/** DTC kinds whose request failed during the scan are passed as null ("not read"). */
function dtcsFromScan(scan: VehicleScan): PrePurchaseDtcs {
  const failed = new Set(scan.errors.map((e) => e.step));
  return {
    stored: failed.has("dtcs_stored") ? null : scan.dtcs.stored,
    pending: failed.has("dtcs_pending") ? null : scan.dtcs.pending,
    permanent: failed.has("dtcs_permanent") ? null : scan.dtcs.permanent,
  };
}

/**
 * Runs the pre-purchase check: full scan (DTCs, readiness, counters, VIN), odometers (PID A6 from
 * every ECU that supports it + optional profile sources), Mode 06, then `assessPrePurchase`.
 * Each step tolerates failures (recorded in `errors`); abort stops the whole flow.
 */
export async function runPrePurchaseCheck(
  session: PrePurchaseSession,
  options: PrePurchaseOptions = {},
): Promise<PrePurchaseReport> {
  const { signal } = options;
  const sig = signal ? { signal } : {};
  const throwIfAborted = () => {
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
  };
  const errors: StepError[] = [];

  throwIfAborted();
  options.onProgress?.("scan");
  const scan = await session.scanVehicle(sig);
  errors.push(...scan.errors);

  throwIfAborted();
  options.onProgress?.("odometer");
  const odometers: OdometerReading[] = [];
  if (scan.supportedPids.includes(PID_ODOMETER)) {
    try {
      for (const { ecu, pid } of await session.readPidPerEcu(PID_ODOMETER, sig)) {
        const km = pid.fields[0]?.value;
        if (typeof km === "number")
          odometers.push({ source: ODOMETER_SOURCE_PID_A6, ecu, km, verified: true });
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      errors.push(stepError("odometer_pid_a6", e));
    }
  }
  for (const reader of options.odometerReaders ?? []) {
    throwIfAborted();
    try {
      const km = await reader.read(sig);
      if (km !== null)
        odometers.push({ source: reader.source, ecu: reader.ecu, km, verified: reader.verified });
    } catch (e) {
      if (isAbort(e)) throw e;
      errors.push(stepError(`odometer_${reader.source}`, e));
    }
  }
  odometers.sort((a, b) => compareEcu(a.ecu, b.ecu) || a.source.localeCompare(b.source));

  let monitorTests: MonitorTestsReport | null = null;
  if (options.readMonitorTests ?? true) {
    throwIfAborted();
    options.onProgress?.("monitor_tests");
    try {
      monitorTests = await session.readMonitorTests(sig);
      errors.push(...monitorTests.errors);
    } catch (e) {
      if (isAbort(e)) throw e;
      errors.push(stepError("monitor_tests", e));
    }
  }

  let hybridBattery: HybridBatteryAnalysis | null = null;
  let hybridInput = options.hybridBattery;
  if (hybridInput === undefined && options.hybridBatteryReader) {
    throwIfAborted();
    options.onProgress?.("hybrid_battery");
    try {
      const reading = await options.hybridBatteryReader.read(sig);
      if (reading !== null) {
        hybridBattery = analyzeHybridBattery(reading);
        // Not enough valid blocks: listed as "not checked — no data", never as healthy.
        hybridInput = hybridPrePurchaseInput(hybridBattery) ?? { healthPercent: Number.NaN, verified: false };
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      errors.push(stepError("hybrid_battery", e));
    }
  }

  throwIfAborted();
  options.onProgress?.("assess");
  const primary = scan.ecus[0];
  const readiness = (scan.readiness.find((r) => r.ecu === primary) ?? scan.readiness[0])?.readiness;
  // The first bitmap request failing means Mode 06 was not really read.
  const mode06Read = monitorTests !== null && !monitorTests.errors.some((e) => e.step === "mode06_00");
  const assessment = assessPrePurchase(
    {
      dtcs: dtcsFromScan(scan),
      readiness,
      recentClear: scan.recentClear,
      distanceWithMilKm: scan.counters.distanceWithMilKm,
      odometers,
      monitorTests: mode06Read && monitorTests ? monitorTests.ecus : undefined,
      hybridBattery: hybridInput,
    },
    options.thresholds,
  );

  return { scan, odometers, monitorTests, hybridBattery, assessment, errors };
}
