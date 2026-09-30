// CLI-side decoding. PIDs and DTC bytes use @obda/core; the VIN decoder stays here until P1-05.

import { decodeDtc, decodeMode01Response, type DecodedPid } from "@obda/core";

export class DecodeError extends Error {
  override name = "DecodeError";
}

/** Mode 09 PID 02 response payload (`49 02 <count> <17 ASCII>`) -> VIN. */
export function decodeVin(payload: Uint8Array): string {
  if (payload[0] !== 0x49 || payload[1] !== 0x02) throw new DecodeError("not a Mode 09 PID 02 response");
  // Skip the item count byte, then any NUL padding some ECUs put in front.
  let start = 3;
  while (start < payload.length && payload[start] === 0x00) start++;
  const vin = String.fromCharCode(...payload.slice(start));
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) throw new DecodeError(`invalid VIN (${vin.length} chars)`);
  return vin;
}

/** Mode 03 response payload on CAN (`43 <count> <2 bytes per DTC>`) -> ["P0301", ...]. */
export function decodeDtcs(payload: Uint8Array): string[] {
  if (payload[0] !== 0x43 || payload.length < 2) throw new DecodeError("not a Mode 03 response");
  const count = payload[1] as number;
  if (payload.length !== 2 + count * 2) {
    throw new DecodeError(`expected ${count} DTCs, got ${payload.length - 2} bytes`);
  }
  const dtcs: string[] = [];
  for (let i = 2; i < payload.length; i += 2) {
    const code = decodeDtc(payload.subarray(i, i + 2));
    if (code) dtcs.push(code);
  }
  return dtcs;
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
