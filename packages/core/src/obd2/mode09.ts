// Mode 09 — vehicle information (SAE J1979): VIN, calibration IDs, CVNs, ECU name.

import type { ObdResponse } from "../elm/parse.js";

export const MODE09_PIDS = { supported: 0x00, vin: 0x02, calid: 0x04, cvn: 0x06, ecu_name: 0x0a } as const;

export interface Mode09Data {
  ecu: string;
  /** CAN: number of data items (NODI) reported by the ECU. Absent for non-CAN protocols. */
  count?: number;
  data: Uint8Array;
  negativeResponse?: number;
  error?: string;
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/**
 * Collects the data bytes of one Mode 09 PID per ECU.
 * CAN: `49 <pid> <NODI> <data>` in one (ISO-TP reassembled) message.
 * Non-CAN (ISO 9141 / KWP / J1850): several `49 <pid> <seq> <4 bytes>` messages, ordered by seq.
 */
export function assembleMode09(
  responses: ObdResponse[],
  pid: number,
  options: { can: boolean },
): Mode09Data[] {
  const groups = new Map<string, { parts: [number, Uint8Array][]; out: Mode09Data }>();
  const group = (ecu: string) => {
    let g = groups.get(ecu);
    if (!g) {
      g = { parts: [], out: { ecu, data: new Uint8Array(0) } };
      groups.set(ecu, g);
    }
    return g;
  };
  for (const { ecu, payload } of responses) {
    if (payload[0] === 0x7f && payload[1] === 0x09 && payload.length >= 3) {
      group(ecu).out.negativeResponse = payload[2] as number;
      continue;
    }
    if (payload[0] !== 0x49 || payload[1] !== pid) continue;
    const g = group(ecu);
    if (payload.length < 3) {
      g.out.error = "truncated Mode 09 response";
    } else if (options.can) {
      g.out.count = payload[2] as number;
      g.parts.push([0, payload.subarray(3)]);
    } else if (payload.length !== 7) {
      g.out.error = "non-CAN Mode 09 messages carry 4 data bytes";
    } else {
      g.parts.push([payload[2] as number, payload.subarray(3)]);
    }
  }
  const result: Mode09Data[] = [];
  for (const { parts, out } of groups.values()) {
    parts.sort((a, b) => a[0] - b[0]);
    const total = parts.reduce((n, [, d]) => n + d.length, 0);
    const data = new Uint8Array(total);
    let offset = 0;
    for (const [, d] of parts) {
      data.set(d, offset);
      offset += d.length;
    }
    result.push({ ...out, data });
  }
  return result.sort((a, b) => compareEcu(a.ecu, b.ecu));
}

/** Printable ASCII with NUL/space padding trimmed; other bytes become '?'. */
function asciiTrim(data: Uint8Array): string {
  const text = Array.from(data, (b) =>
    b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : b === 0 ? "\0" : "?",
  ).join("");
  return text.replace(/^[\0 ]+|[\0 ]+$/g, "");
}

const VIN17_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

export interface VinResult {
  vin: string | null;
  /**
   * True for an ISO 3779 style 17-character VIN. JDM vehicles may report a chassis number
   * (e.g. "ZVW30-1234567") or nothing, so false is not an error.
   */
  valid17: boolean;
}

export function decodeVin(data: Uint8Array): VinResult {
  const vin = asciiTrim(data).replace(/\0/g, "");
  if (vin === "") return { vin: null, valid17: false };
  return { vin, valid17: VIN17_RE.test(vin) };
}

/**
 * For logs and telemetry (CLAUDE.md rule 6): at most the last 6 characters stay visible, and never more
 * than half, so a short chassis number is not shown nearly whole. Up to 6 characters are hidden entirely.
 */
export function maskVin(vin: string | null): string {
  if (!vin) return "(none)";
  if (vin.length <= 6) return "*".repeat(vin.length);
  const visible = Math.min(6, Math.floor(vin.length / 2));
  return "*".repeat(vin.length - visible) + vin.slice(-visible);
}

/** Calibration IDs: 16-byte ASCII blocks, NUL padded. */
export function decodeCalids(data: Uint8Array): string[] {
  if (data.length % 16 !== 0)
    throw new RangeError(`CALID data must be a multiple of 16 bytes, got ${data.length}`);
  const out: string[] = [];
  for (let i = 0; i < data.length; i += 16) out.push(asciiTrim(data.subarray(i, i + 16)).replace(/\0/g, ""));
  return out;
}

/** Calibration verification numbers: 4-byte values, shown as upper-case hex. */
export function decodeCvns(data: Uint8Array): string[] {
  if (data.length % 4 !== 0)
    throw new RangeError(`CVN data must be a multiple of 4 bytes, got ${data.length}`);
  const out: string[] = [];
  for (let i = 0; i < data.length; i += 4) {
    out.push(
      Array.from(data.subarray(i, i + 4), (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(""),
    );
  }
  return out;
}

export interface EcuName {
  /** e.g. "ECM", "TCM"; null when the name does not follow the acronym-name convention. */
  acronym: string | null;
  name: string;
  raw: string;
}

/** ECU name: up to 4 acronym characters, '-', up to 15 name characters (20 bytes, NUL padded). */
export function decodeEcuName(data: Uint8Array): EcuName {
  const raw = asciiTrim(data).replace(/\0/g, "");
  const dash = raw.indexOf("-");
  if (dash < 1 || dash > 4) return { acronym: null, name: raw, raw };
  return { acronym: raw.slice(0, dash), name: raw.slice(dash + 1), raw };
}

export type Mode09Item = keyof Omit<typeof MODE09_PIDS, "supported">;

interface Mode09Values {
  vin: VinResult;
  calid: string[];
  cvn: string[];
  ecu_name: EcuName;
}

export type Mode09Result<K extends Mode09Item> =
  | { ecu: string; value: Mode09Values[K] }
  | { ecu: string; error: string }
  | { ecu: string; negativeResponse: number };

const DECODERS: { [K in Mode09Item]: (d: Uint8Array) => Mode09Values[K] } = {
  vin: decodeVin,
  calid: decodeCalids,
  cvn: decodeCvns,
  ecu_name: decodeEcuName,
};

/** Assembles and decodes one Mode 09 item for every responding ECU. */
export function readMode09<K extends Mode09Item>(
  responses: ObdResponse[],
  item: K,
  options: { can: boolean },
): Mode09Result<K>[] {
  return assembleMode09(responses, MODE09_PIDS[item], options).map((g): Mode09Result<K> => {
    if (g.negativeResponse !== undefined) return { ecu: g.ecu, negativeResponse: g.negativeResponse };
    if (g.error) return { ecu: g.ecu, error: g.error };
    try {
      return { ecu: g.ecu, value: DECODERS[item](g.data) };
    } catch (e) {
      return { ecu: g.ecu, error: (e as Error).message };
    }
  });
}
