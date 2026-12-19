// Alerts from the backend (P3-06 rules, apps/backend/src/alerts/rules.ts) as list rows: i18n keys and
// formatted values only, so the screen stays dumb and the logic is testable.

import type { Alert } from "../api/schemas";

export const KNOWN_ALERT_TYPES = [
  "battery_low",
  "battery_cutoff",
  "battery_disconnected",
  "motion_while_parked",
  "new_dtc",
  "overheat",
  "device_offline",
] as const;
export type KnownAlertType = (typeof KNOWN_ALERT_TYPES)[number];

export type AlertSeverity = "info" | "warning" | "critical";

/** Theme color token for a severity (src/theme/tokens.ts). */
export type SeverityColorToken = "severityInfo" | "severityMedium" | "severityCritical";

export interface AlertDetailLine {
  /** i18n key under `devices.alertDetail.*`. */
  key: string;
  params: Record<string, string | number>;
}

export interface AlertRow {
  id: string;
  at: number;
  severity: AlertSeverity;
  colorToken: SeverityColorToken;
  /** i18n key: `devices.alertType.<type>` or `devices.alertType.unknown`. */
  titleKey: string;
  /** i18n key of the severity label. */
  severityKey: string;
  details: AlertDetailLine[];
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { critical: 2, warning: 1, info: 0 };
const COLOR: Record<AlertSeverity, SeverityColorToken> = {
  info: "severityInfo",
  warning: "severityMedium",
  critical: "severityCritical",
};

/** Unknown severities from a newer server count as warnings: visible, but not alarming. */
export function normalizeSeverity(raw: string): AlertSeverity {
  return raw === "info" || raw === "warning" || raw === "critical" ? raw : "warning";
}

function isKnownType(type: string): type is KnownAlertType {
  return (KNOWN_ALERT_TYPES as readonly string[]).includes(type);
}

/** Millivolts as volts with one decimal: 11750 → "11.8". */
export function formatVolts(mv: number): string {
  return (Math.round(mv / 100) / 10).toFixed(1);
}

export function formatAlert(alert: Alert): AlertRow {
  const severity = normalizeSeverity(alert.severity);
  const d = alert.details;
  const details: AlertDetailLine[] = [];
  if (d.batteryMv !== undefined)
    details.push({ key: "battery", params: { volts: formatVolts(d.batteryMv) } });
  if (d.coolantC !== undefined) details.push({ key: "coolant", params: { celsius: Math.round(d.coolantC) } });
  if (d.speedKmh !== undefined) details.push({ key: "speed", params: { kmh: Math.round(d.speedKmh) } });
  if (d.codes !== undefined && d.codes.length > 0) {
    details.push({ key: "codes", params: { codes: d.codes.slice(0, 10).join(", ") } });
  }
  if (d.lastSeenAt !== undefined) details.push({ key: "lastSeen", params: { at: d.lastSeenAt } });
  return {
    id: alert.id,
    at: alert.at,
    severity,
    colorToken: COLOR[severity],
    titleKey: `devices.alertType.${isKnownType(alert.type) ? alert.type : "unknown"}`,
    severityKey: `devices.severity.${severity}`,
    details: details.map((l) => ({ ...l, key: `devices.alertDetail.${l.key}` })),
  };
}

/** Newest first; at the same time, the more severe first. */
export function buildAlertRows(alerts: readonly Alert[]): AlertRow[] {
  return alerts
    .map(formatAlert)
    .sort(
      (a, b) =>
        b.at - a.at || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || (a.id < b.id ? -1 : 1),
    );
}

/** Highest severity among recent alerts (for the device list badge); null when there are none. */
export function worstSeverity(alerts: readonly Alert[]): AlertSeverity | null {
  let worst: AlertSeverity | null = null;
  for (const a of alerts) {
    const s = normalizeSeverity(a.severity);
    if (worst === null || SEVERITY_RANK[s] > SEVERITY_RANK[worst]) worst = s;
  }
  return worst;
}
