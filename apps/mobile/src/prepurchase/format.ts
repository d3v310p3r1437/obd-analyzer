// Pure helpers that turn the core pre-purchase result into localized text (screen + PDF).

import type { EvidenceValue, FindingSeverity, PrePurchaseCheck, PrePurchaseFinding } from "@obda/core";
import type { Translate } from "../report/render-html";

/** Evidence keys that hold kilometres: shown as whole numbers. */
const KM_KEYS = new Set(["km", "minKm", "maxKm", "spreadKm", "toleranceKm", "distanceWithMilKm"]);

function formatEvidence(key: string, value: EvidenceValue): string | number | boolean {
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "number" && KM_KEYS.has(key)) return Math.round(value);
  return value;
}

/** Interpolation values for a finding's text (arrays joined, km rounded). */
export function findingValues(f: PrePurchaseFinding): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(f.evidence)) out[k] = formatEvidence(k, v);
  return out;
}

export function findingText(f: PrePurchaseFinding, t: Translate): string {
  return t(f.textKey, findingValues(f));
}

/** "Not checked — only one odometer source" style line for a check. */
export function checkText(c: PrePurchaseCheck, t: Translate): string {
  const status = t(`prepurchase.status.${c.status}`);
  return c.reason ? `${status} — ${t(`prepurchase.reasons.${c.reason}`)}` : status;
}

/** Maps finding severity onto the 0..3 DTC severity color scale. */
export function severityLevel(s: FindingSeverity): 0 | 1 | 2 | 3 {
  switch (s) {
    case "info":
      return 0;
    case "minor":
      return 2;
    case "major":
    case "critical":
      return 3;
  }
}

/** Display name of an odometer source (`obd_pid_a6`, `profile:<signal id>`). */
export function odometerSourceText(source: string, t: Translate): string {
  if (source === "obd_pid_a6") return t("prepurchase.odometerSource.pid_a6");
  if (source.startsWith("profile:")) return `${t("prepurchase.odometerSource.profile")} (${source.slice(8)})`;
  return source;
}
