import {
  maskVin,
  summarizeReadiness,
  type FreezeFrame,
  type MonitorStatus,
  type OdometerReading,
  type PrePurchaseAssessment,
  type RecentClearAssessment,
  type VehicleScan,
} from "@obda/core";
import type { DtcKb, DtcLookup } from "@obda/dtc-kb";
import { buildDtcSections, type DtcSection } from "../dtc/dtc-store";

export interface ReportModel {
  generatedAt: number;
  vehicleName: string | null;
  vin: { full: string; masked: string } | null;
  adapter: string | null;
  protocol: string | null;
  summary: {
    totalCodes: number;
    worstSeverity: number | null;
    /** From readiness (PID 01) of the primary ECU; null if not available. */
    mil: boolean | null;
    reportedDtcCount: number | null;
  };
  sections: DtcSection[];
  /** KB lookups for every code in `sections`. */
  details: Record<string, DtcLookup>;
  freezeFrames: FreezeFrame[];
  readiness: { monitors: MonitorStatus[]; supported: number; complete: number; incomplete: string[] } | null;
  recentClear: RecentClearAssessment;
  /** Present when the report comes from the pre-purchase check (P2-06). */
  prePurchase: PrePurchaseSection | null;
}

export interface PrePurchaseSection {
  assessment: PrePurchaseAssessment;
  odometers: OdometerReading[];
  /** Number of steps that could not be read (details stay in the app, not in the PDF). */
  stepErrors: number;
}

export interface ReportInput {
  scan: VehicleScan;
  freezeFrames: FreezeFrame[];
  kb: DtcKb;
  vehicleName: string | null;
  adapter: string | null;
  generatedAt: number;
  make?: string;
  prePurchase?: PrePurchaseSection;
}

export function buildReportModel(input: ReportInput): ReportModel {
  const { scan, kb } = input;
  const sections = buildDtcSections(scan.dtcs, kb, input.make);
  const details: Record<string, DtcLookup> = {};
  for (const s of sections) {
    for (const e of s.ecus)
      for (const i of e.items) details[i.code] ??= kb.lookup(i.code, input.make ? { make: input.make } : {});
  }
  const vinValue = scan.vin.find(
    (r): r is { ecu: string; value: { vin: string; valid17: boolean } } =>
      "value" in r && r.value.vin !== null,
  );
  const primary = scan.readiness[0]?.readiness;
  const severities = sections.map((s) => s.worstSeverity).filter((v): v is number => v !== null);
  return {
    generatedAt: input.generatedAt,
    vehicleName: input.vehicleName,
    vin: vinValue ? { full: vinValue.value.vin, masked: maskVin(vinValue.value.vin) } : null,
    adapter: input.adapter,
    protocol: scan.protocol?.name ?? null,
    summary: {
      totalCodes: sections.reduce((n, s) => n + s.count, 0),
      worstSeverity: severities.length ? Math.max(...severities) : null,
      mil: primary?.mil ?? null,
      reportedDtcCount: primary?.dtcCount ?? null,
    },
    sections,
    details,
    freezeFrames: input.freezeFrames,
    readiness: primary ? { monitors: primary.monitors, ...summarizeReadiness(primary) } : null,
    recentClear: scan.recentClear,
    prePurchase: input.prePurchase ?? null,
  };
}
