// Names and units of live-data fields for charts, CSV headers and replay (recordings store no units).

import { PID_DEFINITIONS } from "@obda/core";

const unitCache = new Map<number, Map<string, string>>();

/** Field units of a PID, read by decoding a zero-filled response (formulas are pure). */
function fieldUnits(pid: number): Map<string, string> {
  const cached = unitCache.get(pid);
  if (cached) return cached;
  const units = new Map<string, string>();
  const def = PID_DEFINITIONS[pid];
  if (def) {
    try {
      for (const f of def.decode(new Uint8Array(def.bytes))) units.set(f.key, f.unit);
    } catch {
      // Unknown layout: no units.
    }
  }
  unitCache.set(pid, units);
  return units;
}

export function pidUnit(pid: number, field: string): string {
  return fieldUnits(pid).get(field) ?? "";
}

export function pidName(pid: number, language: string): string {
  const def = PID_DEFINITIONS[pid];
  if (!def) return `PID ${pid.toString(16).toUpperCase().padStart(2, "0")}`;
  return language === "en" && def.name.en ? def.name.en : def.name.mn;
}

/** Chart/CSV label for a series key `${ecu}:${pid}:${field}`. */
export function seriesLabel(key: string, language: string): string {
  const [ecu, pidText, field] = key.split(":");
  const pid = Number(pidText);
  const name = Number.isInteger(pid) ? pidName(pid, language) : key;
  const suffix = field && field !== "value" ? ` · ${field}` : "";
  return `${name}${suffix}${ecu ? ` (${ecu})` : ""}`;
}
