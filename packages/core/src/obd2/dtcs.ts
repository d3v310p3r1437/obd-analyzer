// Mode 03 (stored), 07 (pending), 0A (permanent) DTC reads and Mode 04 (clear) — SAE J1979 / J2012.

import type { ObdResponse } from "../elm/parse.js";
import { decodeDtc } from "./dtc.js";

export const DTC_MODES = {
  stored: { request: 0x03, response: 0x43 },
  pending: { request: 0x07, response: 0x47 },
  permanent: { request: 0x0a, response: 0x4a },
} as const;

export type DtcKind = keyof typeof DTC_MODES;

export interface DtcParseOptions {
  /** ISO 15765-4 (CAN) responses carry a count byte; older protocols send 3 codes per message. */
  can: boolean;
}

/** Extracts DTC codes from one response message. 00 00 slots (padding) are skipped. */
export function parseDtcPayload(payload: Uint8Array, kind: DtcKind, options: DtcParseOptions): string[] {
  const sid = DTC_MODES[kind].response;
  if (payload[0] !== sid) throw new RangeError(`not a ${kind} DTC response (expected 0x${sid.toString(16)})`);
  let start: number;
  if (options.can) {
    // ISO 15765-4: 4x NN [pairs] — the count byte is mandatory on CAN.
    if (payload.length < 2) throw new RangeError("truncated DTC response");
    const count = payload[1] as number;
    if (payload.length !== 2 + count * 2) {
      throw new RangeError(`DTC count ${count} does not match ${payload.length - 2} data bytes`);
    }
    start = 2;
  } else {
    if (payload.length !== 7) throw new RangeError("non-CAN DTC responses carry exactly 3 DTC slots");
    start = 1;
  }
  const codes: string[] = [];
  for (let i = start; i < payload.length; i += 2) {
    const code = decodeDtc(payload.subarray(i, i + 2));
    if (code) codes.push(code);
  }
  return codes;
}

export interface EcuDtcs {
  ecu: string;
  dtcs: string[];
  /** UDS/OBD negative response code when the ECU answered 7F. */
  negativeResponse?: number;
  /** Set when the ECU's answer could not be parsed. */
  error?: string;
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/**
 * Groups DTC responses per ECU. Multiple messages from one ECU (non-CAN protocols) are merged,
 * duplicates removed, and one misbehaving ECU does not hide the others' codes.
 */
export function groupDtcsByEcu(responses: ObdResponse[], kind: DtcKind, options: DtcParseOptions): EcuDtcs[] {
  const { request, response } = DTC_MODES[kind];
  const groups = new Map<string, EcuDtcs>();
  const group = (ecu: string): EcuDtcs => {
    let g = groups.get(ecu);
    if (!g) {
      g = { ecu, dtcs: [] };
      groups.set(ecu, g);
    }
    return g;
  };
  for (const { ecu, payload } of responses) {
    if (payload[0] === 0x7f && payload[1] === request && payload.length >= 3) {
      group(ecu).negativeResponse = payload[2] as number;
      continue;
    }
    if (payload[0] !== response) continue;
    const g = group(ecu);
    try {
      for (const code of parseDtcPayload(payload, kind, options)) {
        if (!g.dtcs.includes(code)) g.dtcs.push(code);
      }
    } catch (e) {
      g.error = `invalid DTC response: ${(e as Error).message}`;
    }
  }
  return [...groups.values()].sort((a, b) => compareEcu(a.ecu, b.ecu));
}

export type DtcSystem = "powertrain" | "chassis" | "body" | "network";

export interface DtcInfo {
  code: string;
  system: DtcSystem;
  /** "sae": code defined by SAE J2012 (generic); "manufacturer": OEM specific. */
  scope: "sae" | "manufacturer";
}

const SYSTEMS: Record<string, DtcSystem> = { P: "powertrain", C: "chassis", B: "body", U: "network" };

export function describeDtc(code: string): DtcInfo {
  const m = /^([PCBU])([0-3])([0-9A-F])([0-9A-F]{2})$/.exec(code);
  if (!m) throw new RangeError(`invalid DTC ${JSON.stringify(code)}`);
  const [, letter, d1, d2] = m as unknown as [string, string, string, string];
  let scope: DtcInfo["scope"];
  if (letter === "P") {
    // P0, P2: SAE. P1: manufacturer. P3: P30-P33 manufacturer, P34-P39 SAE.
    scope = d1 === "1" || (d1 === "3" && parseInt(d2, 16) <= 3) ? "manufacturer" : "sae";
  } else {
    // B/C/U: 0 SAE, 1-2 manufacturer, 3 SAE (reserved).
    scope = d1 === "1" || d1 === "2" ? "manufacturer" : "sae";
  }
  return { code, system: SYSTEMS[letter] as DtcSystem, scope };
}

export interface EcuDescription {
  ecu: string;
  /** 0..7 for the ISO 15765-4 11-bit response ids 7E8..7EF. */
  index: number | null;
  /** Typical role by convention only — manufacturers vary. */
  typicalRole: "engine" | "transmission" | null;
  /** Always false: this is a convention, not read from the vehicle (CLAUDE.md rule 5). */
  verified: false;
}

export function describeEcu(ecu: string): EcuDescription {
  const upper = ecu.toUpperCase();
  let index: number | null = null;
  let source: number | null = null;
  if (/^7E[89A-F]$/.test(upper)) index = parseInt(upper.slice(2), 16) - 8;
  else if (/^18DAF1[0-9A-F]{2}$/.test(upper)) source = parseInt(upper.slice(6), 16);
  let typicalRole: EcuDescription["typicalRole"] = null;
  if (index === 0 || source === 0x10) typicalRole = "engine";
  else if (index === 1 || source === 0x18) typicalRole = "transmission";
  return { ecu: upper, index, typicalRole, verified: false };
}

/** Mode 04 request. Changes ECU state: the driver blocks it unless writes are explicitly allowed (P1-15). */
export function buildClearDtcRequest(): Uint8Array {
  return Uint8Array.of(0x04);
}

export interface ClearResult {
  ecu: string;
  cleared: boolean;
  negativeResponse?: number;
}

/** 44 = cleared; 7F 04 22 = conditions not correct (e.g. engine running). */
export function parseClearDtcResponse(responses: ObdResponse[]): ClearResult[] {
  return responses.map(({ ecu, payload }) => {
    if (payload[0] === 0x44) return { ecu, cleared: true };
    if (payload[0] === 0x7f && payload[1] === 0x04 && payload.length >= 3) {
      return { ecu, cleared: false, negativeResponse: payload[2] as number };
    }
    return { ecu, cleared: false };
  });
}
