// CLI-side formatting of @obda/core decoder output (Mongolian labels and units).

import { decodeMode01Response, type DecodedPid } from "@obda/core";

export class DecodeError extends Error {
  override name = "DecodeError";
}

/** Mode 01 response payload -> first decoded PID. */
export function decodePid(payload: Uint8Array): DecodedPid {
  let decoded: DecodedPid[];
  try {
    decoded = decodeMode01Response(payload);
  } catch (e) {
    throw new DecodeError((e as Error).message);
  }
  const [first] = decoded;
  if (!first) throw new DecodeError("empty Mode 01 response");
  return first;
}

const UNITS_MN: Record<string, string> = {
  rpm: "эрг/мин",
  "km/h": "км/ц",
  km: "км",
  s: "сек",
  min: "мин",
  "L/h": "л/ц",
  "g/s": "г/сек",
  V: "В",
  mA: "мА",
  Pa: "Па",
  kPa: "кПа",
  Nm: "Нм",
};

const UNITLESS = new Set(["enum", "bool", "count", "bitmask", "pid_list", "raw", "dtc", "ratio"]);

function formatValue(value: unknown, unit: string): string {
  if (value === null) return "—";
  if (Array.isArray(value)) {
    return value.map((n: number) => n.toString(16).toUpperCase().padStart(2, "0")).join(" ") || "(байхгүй)";
  }
  if (typeof value === "boolean") return value ? "тийм" : "үгүй";
  if (typeof value === "number") {
    const rounded = Math.round(value * 1000) / 1000;
    return UNITLESS.has(unit) ? String(rounded) : `${rounded} ${UNITS_MN[unit] ?? unit}`;
  }
  return String(value);
}

/** "Хөдөлгүүрийн эргэлт: 1726 эрг/мин"; multi-field PIDs: "name: key=value unit, ...". */
export function formatPid(d: DecodedPid): string {
  const [only] = d.fields;
  if (d.fields.length === 1 && only) return `${d.name.mn}: ${formatValue(only.value, only.unit)}`;
  return `${d.name.mn}: ${d.fields.map((f) => `${f.key}=${formatValue(f.value, f.unit)}`).join(", ")}`;
}
