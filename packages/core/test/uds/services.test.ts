import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "../../src/bytes/index.js";
import {
  DTC_FORMATS,
  UdsError,
  UdsNegativeResponseError,
  decodeDiagnosticSessionControl,
  decodeDtcCount,
  decodeDtcList,
  decodeDtcStatus,
  decodeReadDataByIdentifier,
  decodeUdsDtc,
  encodeDiagnosticSessionControl,
  encodeReadDataByIdentifier,
  encodeReadDtcInformation,
  encodeTesterPresent,
  nrcName,
} from "../../src/index.js";

const h = (s: string) => hexToBytes(s.replace(/\s+/g, ""));
const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof UdsError ? e.code : String(e);
  }
  return undefined;
}

describe("encoders", () => {
  it("builds session, tester present, DID and DTC requests", () => {
    expect(hex(encodeDiagnosticSessionControl(0x03))).toBe("10 03");
    expect(hex(encodeDiagnosticSessionControl(0x01))).toBe("10 01");
    expect(hex(encodeTesterPresent(true))).toBe("3E 80");
    expect(hex(encodeTesterPresent(false))).toBe("3E 00");
    expect(hex(encodeReadDataByIdentifier([0xf190]))).toBe("22 F1 90");
    expect(hex(encodeReadDataByIdentifier([0xf190, 0x0001, 0xf18c]))).toBe("22 F1 90 00 01 F1 8C");
    expect(hex(encodeReadDtcInformation(0x02, 0xff))).toBe("19 02 FF");
    expect(hex(encodeReadDtcInformation(0x0a))).toBe("19 0A");
  });

  it("rejects bad arguments", () => {
    expect(code(() => encodeDiagnosticSessionControl(0))).toBe("INVALID_REQUEST");
    expect(code(() => encodeDiagnosticSessionControl(0x83))).toBe("INVALID_REQUEST");
    expect(code(() => encodeDiagnosticSessionControl(0x100))).toBe("INVALID_REQUEST");
    for (const session of [0x02, 0x04, 0x40, 0x81]) {
      expect(code(() => encodeDiagnosticSessionControl(session))).toBe("INVALID_REQUEST");
    }
    expect(code(() => encodeReadDataByIdentifier([]))).toBe("INVALID_REQUEST");
    expect(code(() => encodeReadDataByIdentifier([1, 2, 3, 4]))).toBe("INVALID_REQUEST");
    expect(code(() => encodeReadDataByIdentifier([0x10000]))).toBe("INVALID_REQUEST");
    expect(code(() => encodeReadDataByIdentifier([1.5]))).toBe("INVALID_REQUEST");
    expect(code(() => encodeReadDtcInformation(0x02, -1))).toBe("INVALID_REQUEST");
  });
});

describe("DiagnosticSessionControl response", () => {
  it("decodes P2 (ms) and P2* (10 ms units)", () => {
    expect(decodeDiagnosticSessionControl(h("50 03 00 32 01 F4"), 0x03)).toEqual({
      session: 0x03,
      timing: { p2Ms: 50, p2StarMs: 5000 },
    });
  });

  it("accepts a response without timing record", () => {
    expect(decodeDiagnosticSessionControl(h("50 01"), 0x01)).toEqual({ session: 1, timing: null });
  });

  it("rejects a wrong echo or length", () => {
    expect(code(() => decodeDiagnosticSessionControl(h("50 01 00 32 01 F4"), 0x03))).toBe(
      "MALFORMED_RESPONSE",
    );
    expect(code(() => decodeDiagnosticSessionControl(h("50 03 00"), 0x03))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeDiagnosticSessionControl(h("62 F1 90"), 0x03))).toBe("MALFORMED_RESPONSE");
  });
});

describe("ReadDataByIdentifier response", () => {
  it("returns the data of a single DID", () => {
    const [v] = decodeReadDataByIdentifier(h("62 F1 90 31 32 33"), [0xf190]);
    expect(v?.did).toBe(0xf190);
    expect(hex(v!.data)).toBe("31 32 33");
  });

  it("splits several DIDs with known lengths", () => {
    const out = decodeReadDataByIdentifier(h("62 01 00 AA BB 01 01 CC"), [0x0100, 0x0101], { 0x0100: 2 });
    expect(out.map((v) => [v.did, hex(v.data)])).toEqual([
      [0x0100, "AA BB"],
      [0x0101, "CC"],
    ]);
  });

  it("needs the length of all but the last DID", () => {
    expect(code(() => decodeReadDataByIdentifier(h("62 01 00 AA 01 01 CC"), [0x0100, 0x0101]))).toBe(
      "INVALID_REQUEST",
    );
  });

  it("rejects lengths that are not whole non-negative numbers", () => {
    for (const len of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        code(() =>
          decodeReadDataByIdentifier(h("62 01 00 AA BB 01 01 CC"), [0x0100, 0x0101], { 0x0100: len }),
        ),
      ).toBe("INVALID_REQUEST");
    }
  });

  it("rejects mismatched DIDs and truncated data", () => {
    expect(code(() => decodeReadDataByIdentifier(h("62 F1 91 31"), [0xf190]))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeReadDataByIdentifier(h("62 F1"), [0xf190]))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeReadDataByIdentifier(h("62 01 00 AA"), [0x0100, 0x0101], { 0x0100: 2 }))).toBe(
      "MALFORMED_RESPONSE",
    );
  });
});

describe("ReadDTCInformation responses", () => {
  it("decodes the DTC count", () => {
    expect(decodeDtcCount(h("59 01 FF 01 00 02"))).toEqual({ availabilityMask: 0xff, format: 1, count: 2 });
    expect(DTC_FORMATS[1]).toBe("ISO_14229-1_DTCFormat");
    expect(code(() => decodeDtcCount(h("59 01 FF 01 00")))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeDtcCount(h("59 02 FF 01 00 02")))).toBe("MALFORMED_RESPONSE");
  });

  it("decodes DTC records with status", () => {
    const r = decodeDtcList(h("59 02 FF 01 33 1C 2F C1 00 87 08"), 0x02);
    expect(r.availabilityMask).toBe(0xff);
    expect(r.dtcs.map((d) => [d.raw, d.code, d.statusByte])).toEqual([
      ["01331C", "P0133-1C", 0x2f],
      ["C10087", "U0100-87", 0x08],
    ]);
    expect(r.dtcs[1]?.status.confirmed).toBe(true);
  });

  it("accepts an empty list and rejects partial records", () => {
    expect(decodeDtcList(h("59 02 FF"), 0x02).dtcs).toEqual([]);
    expect(code(() => decodeDtcList(h("59 02 FF 01 33 1C"), 0x02))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeDtcList(h("59 02"), 0x02))).toBe("MALFORMED_RESPONSE");
    expect(code(() => decodeDtcList(h("59 0A FF"), 0x02))).toBe("MALFORMED_RESPONSE");
  });
});

describe("DTC status and codes", () => {
  it("decodes every status bit", () => {
    expect(decodeDtcStatus(0x00)).toEqual({
      testFailed: false,
      testFailedThisOperationCycle: false,
      pending: false,
      confirmed: false,
      testNotCompletedSinceLastClear: false,
      testFailedSinceLastClear: false,
      testNotCompletedThisOperationCycle: false,
      warningIndicatorRequested: false,
    });
    expect(Object.values(decodeDtcStatus(0xff)).every(Boolean)).toBe(true);
    expect(decodeDtcStatus(0x8c)).toMatchObject({
      pending: true,
      confirmed: true,
      warningIndicatorRequested: true,
    });
  });

  it("formats the J2012 code and failure type", () => {
    expect(decodeUdsDtc(h("C1 00 87 08")).code).toBe("U0100-87");
    expect(decodeUdsDtc(h("00 00 00 00")).code).toBe("P0000-00");
    expect(() => decodeUdsDtc(h("01 33 1C"))).toThrow(RangeError);
  });
});

describe("negative responses", () => {
  it("names known and unknown NRCs", () => {
    expect(nrcName(0x31)).toBe("requestOutOfRange");
    expect(nrcName(0x78)).toBe("requestCorrectlyReceivedResponsePending");
    expect(nrcName(0xf0)).toBe("unknown");
    const e = new UdsNegativeResponseError(0x22, 0x31);
    expect(e.code).toBe("NEGATIVE_RESPONSE");
    expect(e.nrcName).toBe("requestOutOfRange");
    expect(e.message).toBe("service 0x22 rejected with NRC 0x31 (requestOutOfRange)");
  });
});
