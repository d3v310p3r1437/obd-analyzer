import { decodeDtc } from "../obd2/dtc.js";

/** ISO 14229-1 Annex D.2 DTC status bits. */
export interface UdsDtcStatus {
  testFailed: boolean;
  testFailedThisOperationCycle: boolean;
  pending: boolean;
  confirmed: boolean;
  testNotCompletedSinceLastClear: boolean;
  testFailedSinceLastClear: boolean;
  testNotCompletedThisOperationCycle: boolean;
  /** The ECU asks for a warning lamp (e.g. the MIL) because of this DTC. */
  warningIndicatorRequested: boolean;
}

export interface UdsDtc {
  /** 3-byte DTC number as hex, e.g. "01331C". */
  raw: string;
  /**
   * SAE J2012 reading of the first two bytes plus the failure type byte, e.g. "P0133-1C". Only
   * meaningful when the ECU reports DTC format 0x00/0x04 (SAE J2012-DA); most UDS ECUs do.
   */
  code: string;
  /** Failure type byte (third byte): the kind of fault, e.g. 0x1C = "circuit voltage out of range". */
  failureType: number;
  /** Raw status byte. */
  statusByte: number;
  status: UdsDtcStatus;
}

/** Status mask that asks for every DTC the ECU has. */
export const DTC_STATUS_MASK_ALL = 0xff;

/** ISO 14229-1 DTCFormatIdentifier values. */
export const DTC_FORMATS: Readonly<Record<number, string>> = {
  0x00: "SAE_J2012-DA_DTCFormat_00",
  0x01: "ISO_14229-1_DTCFormat",
  0x02: "SAE_J1939-73_DTCFormat",
  0x03: "ISO_11992-4_DTCFormat",
  0x04: "SAE_J2012-DA_DTCFormat_04",
};

export function decodeDtcStatus(byte: number): UdsDtcStatus {
  const bit = (n: number) => (byte & (1 << n)) !== 0;
  return {
    testFailed: bit(0),
    testFailedThisOperationCycle: bit(1),
    pending: bit(2),
    confirmed: bit(3),
    testNotCompletedSinceLastClear: bit(4),
    testFailedSinceLastClear: bit(5),
    testNotCompletedThisOperationCycle: bit(6),
    warningIndicatorRequested: bit(7),
  };
}

/** Decodes one 4-byte DTCAndStatusRecord (3 DTC bytes + status). */
export function decodeUdsDtc(record: Uint8Array): UdsDtc {
  if (record.length !== 4) throw new RangeError("a UDS DTC record is 4 bytes");
  const ftb = record[2] as number;
  const statusByte = record[3] as number;
  const raw = Array.from(record.subarray(0, 3), (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(
    "",
  );
  const base = decodeDtc(record.subarray(0, 2)) ?? "P0000";
  return {
    raw,
    code: `${base}-${ftb.toString(16).toUpperCase().padStart(2, "0")}`,
    failureType: ftb,
    statusByte,
    status: decodeDtcStatus(statusByte),
  };
}
