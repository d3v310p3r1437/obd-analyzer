import { decodeUdsDtc, type UdsDtc } from "./dtc.js";
import { UdsError, hex2 } from "./errors.js";

/** UDS (ISO 14229-1) service ids implemented by the client (P2-01). */
export const UDS_SERVICES = {
  diagnosticSessionControl: 0x10,
  readDtcInformation: 0x19,
  readDataByIdentifier: 0x22,
  testerPresent: 0x3e,
} as const;

/** Negative response service id. */
export const NEGATIVE_RESPONSE = 0x7f;

/** Positive response SID = request SID + 0x40. */
export const POSITIVE_OFFSET = 0x40;

/** "Suppress positive response" bit of a sub-function byte. */
export const SUPPRESS_POSITIVE_RESPONSE = 0x80;

export const DIAGNOSTIC_SESSIONS = {
  default: 0x01,
  programming: 0x02,
  extended: 0x03,
  safetySystem: 0x04,
} as const;

export type DiagnosticSessionName = keyof typeof DIAGNOSTIC_SESSIONS;

/** Sessions the client may request: default (0x01) and extended (0x03). */
export const ALLOWED_DIAGNOSTIC_SESSIONS: ReadonlySet<number> = new Set([
  DIAGNOSTIC_SESSIONS.default,
  DIAGNOSTIC_SESSIONS.extended,
]);

/** ReadDTCInformation (0x19) sub-functions supported by the client. */
export const DTC_REPORT_TYPES = {
  reportNumberOfDtcByStatusMask: 0x01,
  reportDtcByStatusMask: 0x02,
  reportSupportedDtc: 0x0a,
} as const;

/**
 * Most ELM327 adapters send only single-frame requests (7 data bytes), so a ReadDataByIdentifier
 * request carries at most 3 DIDs (1 + 3 x 2 bytes).
 */
export const MAX_DIDS_PER_REQUEST = 3;

function malformed(message: string): UdsError {
  return new UdsError("MALFORMED_RESPONSE", message);
}

function checkByte(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new UdsError("INVALID_REQUEST", `${name} must be a byte, got ${value}`);
  }
}

function checkDid(did: number): void {
  if (!Number.isInteger(did) || did < 0 || did > 0xffff) {
    throw new UdsError("INVALID_REQUEST", `DID must be 0x0000..0xFFFF, got ${did}`);
  }
}

/** Throws unless `payload` is the positive response to `service` (and echoes `subFunction`). */
export function expectPositive(payload: Uint8Array, service: number, subFunction?: number): void {
  if (payload[0] !== service + POSITIVE_OFFSET) {
    throw malformed(`expected response 0x${hex2(service + POSITIVE_OFFSET)}, got 0x${hex2(payload[0] ?? 0)}`);
  }
  if (subFunction !== undefined) {
    const echoed = payload[1];
    if (echoed === undefined || (echoed & 0x7f) !== (subFunction & 0x7f)) {
      throw malformed(`sub-function 0x${hex2(subFunction & 0x7f)} not echoed`);
    }
  }
}

// -- 0x10 DiagnosticSessionControl ---------------------------------------------------------------

export function encodeDiagnosticSessionControl(session: number): Uint8Array {
  checkByte("session", session);
  if (!ALLOWED_DIAGNOSTIC_SESSIONS.has(session)) {
    throw new UdsError("INVALID_REQUEST", `session 0x${hex2(session)} not allowed (only 0x01, 0x03)`);
  }
  return Uint8Array.of(UDS_SERVICES.diagnosticSessionControl, session);
}

export interface SessionTiming {
  /** P2server_max: how long the ECU may take before its first answer (ms). */
  p2Ms: number;
  /** P2*server_max: how long the ECU may take after a "response pending" (ms). */
  p2StarMs: number;
}

export interface DiagnosticSessionResponse {
  session: number;
  /** Null when the ECU omits the timing record (older / KWP-style ECUs do). */
  timing: SessionTiming | null;
}

export function decodeDiagnosticSessionControl(
  payload: Uint8Array,
  session: number,
): DiagnosticSessionResponse {
  expectPositive(payload, UDS_SERVICES.diagnosticSessionControl, session);
  if (payload.length === 2) return { session: session & 0x7f, timing: null };
  if (payload.length !== 6) throw malformed(`session response has ${payload.length} bytes, expected 2 or 6`);
  const p2Ms = ((payload[2] as number) << 8) | (payload[3] as number);
  const p2StarMs = (((payload[4] as number) << 8) | (payload[5] as number)) * 10;
  return { session: session & 0x7f, timing: { p2Ms, p2StarMs } };
}

// -- 0x3E TesterPresent ---------------------------------------------------------------------------

export function encodeTesterPresent(suppressResponse: boolean): Uint8Array {
  return Uint8Array.of(UDS_SERVICES.testerPresent, suppressResponse ? SUPPRESS_POSITIVE_RESPONSE : 0x00);
}

// -- 0x22 ReadDataByIdentifier --------------------------------------------------------------------

export function encodeReadDataByIdentifier(dids: readonly number[]): Uint8Array {
  if (dids.length === 0 || dids.length > MAX_DIDS_PER_REQUEST) {
    throw new UdsError("INVALID_REQUEST", `1..${MAX_DIDS_PER_REQUEST} DIDs per request, got ${dids.length}`);
  }
  const out: number[] = [UDS_SERVICES.readDataByIdentifier];
  for (const did of dids) {
    checkDid(did);
    out.push(did >> 8, did & 0xff);
  }
  return Uint8Array.from(out);
}

export interface DidValue {
  did: number;
  data: Uint8Array;
}

/**
 * Splits a 0x62 response into DID records. With several DIDs the response has no separators, so the
 * data length of every DID except the last must be known (`lengths`, e.g. from a vehicle profile).
 */
export function decodeReadDataByIdentifier(
  payload: Uint8Array,
  dids: readonly number[],
  lengths: Readonly<Record<number, number>> = {},
): DidValue[] {
  expectPositive(payload, UDS_SERVICES.readDataByIdentifier);
  const out: DidValue[] = [];
  let pos = 1;
  dids.forEach((did, i) => {
    if (pos + 2 > payload.length) throw malformed(`response ends before DID 0x${did.toString(16)}`);
    const echoed = ((payload[pos] as number) << 8) | (payload[pos + 1] as number);
    if (echoed !== did) {
      throw malformed(`expected DID 0x${did.toString(16)}, got 0x${echoed.toString(16)}`);
    }
    pos += 2;
    const last = i === dids.length - 1;
    const len = last ? payload.length - pos : lengths[did];
    if (len === undefined) {
      throw new UdsError(
        "INVALID_REQUEST",
        `data length of DID 0x${did.toString(16)} is needed to split the response`,
      );
    }
    if (!Number.isInteger(len) || len < 0) {
      throw new UdsError(
        "INVALID_REQUEST",
        `data length of DID 0x${did.toString(16)} must be >= 0, got ${len}`,
      );
    }
    if (pos + len > payload.length) throw malformed(`DID 0x${did.toString(16)} data is truncated`);
    out.push({ did, data: payload.slice(pos, pos + len) });
    pos += len;
  });
  return out;
}

// -- 0x19 ReadDTCInformation ----------------------------------------------------------------------

export function encodeReadDtcInformation(reportType: number, statusMask?: number): Uint8Array {
  checkByte("reportType", reportType);
  if (statusMask === undefined) return Uint8Array.of(UDS_SERVICES.readDtcInformation, reportType);
  checkByte("statusMask", statusMask);
  return Uint8Array.of(UDS_SERVICES.readDtcInformation, reportType, statusMask);
}

export interface DtcCountResponse {
  /** Status bits the ECU supports. */
  availabilityMask: number;
  /** DTCFormatIdentifier (see DTC_FORMATS). */
  format: number;
  count: number;
}

export function decodeDtcCount(payload: Uint8Array): DtcCountResponse {
  expectPositive(payload, UDS_SERVICES.readDtcInformation, DTC_REPORT_TYPES.reportNumberOfDtcByStatusMask);
  if (payload.length !== 6) throw malformed(`DTC count response has ${payload.length} bytes, expected 6`);
  return {
    availabilityMask: payload[2] as number,
    format: payload[3] as number,
    count: ((payload[4] as number) << 8) | (payload[5] as number),
  };
}

export interface DtcListResponse {
  availabilityMask: number;
  dtcs: UdsDtc[];
}

/** Decodes sub-function 0x02 / 0x0A responses: availability mask + 4-byte DTC records. */
export function decodeDtcList(payload: Uint8Array, reportType: number): DtcListResponse {
  expectPositive(payload, UDS_SERVICES.readDtcInformation, reportType);
  if (payload.length < 3) throw malformed("DTC list response without availability mask");
  const body = payload.subarray(3);
  if (body.length % 4 !== 0) throw malformed(`DTC records are 4 bytes; ${body.length} bytes left`);
  const dtcs: UdsDtc[] = [];
  for (let i = 0; i < body.length; i += 4) dtcs.push(decodeUdsDtc(body.subarray(i, i + 4)));
  return { availabilityMask: payload[2] as number, dtcs };
}
