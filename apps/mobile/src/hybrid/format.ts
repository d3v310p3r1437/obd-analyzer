// Pure helpers that turn the core hybrid battery analysis (P2-04) into display values.

import type {
  HybridBand,
  HybridBatteryAnalysis,
  HybridBlock,
  HybridFinding,
  HybridSeverity,
} from "@obda/core";
import type { Translate } from "../report/render-html";

/** Evidence arrays (block numbers) are shown as "7, 11"; voltages keep 2 decimals. */
export function hybridFindingValues(f: HybridFinding): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(f.evidence)) {
    if (Array.isArray(v)) out[k] = v.join(", ");
    else if (typeof v === "number" && k.endsWith("V")) out[k] = v.toFixed(2);
    else out[k] = v;
  }
  return out;
}

export function hybridFindingText(f: HybridFinding, t: Translate): string {
  return t(f.textKey, hybridFindingValues(f));
}

/** Maps hybrid severity onto the 0..3 DTC severity color scale. */
export function hybridSeverityLevel(s: HybridSeverity): 0 | 2 | 3 {
  switch (s) {
    case "info":
      return 0;
    case "minor":
      return 2;
    case "major":
      return 3;
  }
}

/** Band → severity color level (good green … bad red; no data neutral). */
export function hybridBandLevel(b: HybridBand): 0 | 1 | 2 | 3 {
  switch (b) {
    case "good":
      return 1;
    case "fair":
      return 2;
    case "poor":
    case "bad":
      return 3;
    case "insufficient_data":
      return 0;
  }
}

/** Block status → severity color level. */
export function blockLevel(b: HybridBlock): 0 | 1 | 2 | 3 {
  switch (b.status) {
    case "ok":
      return 1;
    case "high":
      return 2;
    case "weak":
      return 3;
    case "invalid":
      return 0;
  }
}

export interface BlockBar {
  index: number;
  /** 0..1 width of the bar; the chart zooms to the valid voltage range so small gaps show. */
  fraction: number;
  label: string;
  level: 0 | 1 | 2 | 3;
}

/**
 * Bars for the block chart. The axis starts a little below the lowest valid block (otherwise
 * 15.2 V vs 15.6 V would look the same); invalid blocks get an empty bar and a "—" label.
 */
export function blockBars(a: HybridBatteryAnalysis): BlockBar[] {
  const stats = a.stats;
  const floor = stats ? stats.minV - Math.max(0.2, stats.spreadV) : 0;
  const ceil = stats ? stats.maxV : 1;
  const range = ceil - floor || 1;
  return a.blocks.map((b) => {
    const valid = b.status !== "invalid" && Number.isFinite(b.voltage);
    return {
      index: b.index,
      fraction: valid && stats ? Math.min(1, Math.max(0.05, (b.voltage - floor) / range)) : 0,
      label: valid ? `${b.voltage.toFixed(2)} V` : "—",
      level: blockLevel(b),
    };
  });
}

/** "±0.05 V" style delta label; empty for invalid blocks. */
export function deltaLabel(b: HybridBlock): string {
  if (!Number.isFinite(b.deltaV)) return "";
  const sign = b.deltaV > 0 ? "+" : b.deltaV < 0 ? "−" : "±";
  return `${sign}${Math.abs(b.deltaV).toFixed(2)} V`;
}
