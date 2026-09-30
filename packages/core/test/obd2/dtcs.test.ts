import { describe, expect, it } from "vitest";
import { hexToBytes } from "../../src/bytes/index.js";
import {
  DTC_MODES,
  buildClearDtcRequest,
  describeDtc,
  describeEcu,
  groupDtcsByEcu,
  parseClearDtcResponse,
  parseDtcPayload,
} from "../../src/obd2/index.js";

const r = (ecu: string, h: string) => ({ ecu, payload: hexToBytes(h) });

describe("parseDtcPayload", () => {
  it("CAN: count byte then pairs", () => {
    expect(parseDtcPayload(hexToBytes("43 02 03 01 04 20"), "stored", { can: true })).toEqual([
      "P0301",
      "P0420",
    ]);
    expect(parseDtcPayload(hexToBytes("43 00"), "stored", { can: true })).toEqual([]);
    expect(parseDtcPayload(hexToBytes("47 01 01 33"), "pending", { can: true })).toEqual(["P0133"]);
    expect(parseDtcPayload(hexToBytes("4A 01 C1 00"), "permanent", { can: true })).toEqual(["U0100"]);
  });

  it("CAN: the count byte is mandatory", () => {
    expect(() => parseDtcPayload(hexToBytes("43 03 01 04 20"), "stored", { can: true })).toThrow(RangeError);
  });

  it("non-CAN: three slots per message, 00 00 padding skipped", () => {
    expect(parseDtcPayload(hexToBytes("43 01 33 00 00 00 00"), "stored", { can: false })).toEqual(["P0133"]);
    expect(parseDtcPayload(hexToBytes("43 03 01 04 20 81 23"), "stored", { can: false })).toEqual([
      "P0301",
      "P0420",
      "B0123",
    ]);
  });

  it("rejects wrong service and inconsistent lengths", () => {
    expect(() => parseDtcPayload(hexToBytes("47 00"), "stored", { can: true })).toThrow(RangeError);
    expect(() => parseDtcPayload(hexToBytes("43 03 01 01"), "stored", { can: true })).toThrow(RangeError);
    expect(() => parseDtcPayload(hexToBytes("43 01 33 00"), "stored", { can: false })).toThrow(RangeError);
    expect(() => parseDtcPayload(hexToBytes("43"), "stored", { can: true })).toThrow(RangeError);
  });

  it("knows the request/response service ids", () => {
    expect(DTC_MODES).toEqual({
      stored: { request: 0x03, response: 0x43 },
      pending: { request: 0x07, response: 0x47 },
      permanent: { request: 0x0a, response: 0x4a },
    });
  });
});

describe("groupDtcsByEcu", () => {
  it("groups per ECU, merges multiple messages, removes duplicates, sorts ECUs", () => {
    const groups = groupDtcsByEcu(
      [r("7E9", "43 01 07 00"), r("7E8", "43 02 03 01 04 20"), r("7EA", "43 00")],
      "stored",
      { can: true },
    );
    expect(groups).toEqual([
      { ecu: "7E8", dtcs: ["P0301", "P0420"] },
      { ecu: "7E9", dtcs: ["P0700"] },
      { ecu: "7EA", dtcs: [] },
    ]);
  });

  it("non-CAN: merges the 3-code messages of one ECU", () => {
    const groups = groupDtcsByEcu(
      [r("10", "43 01 01 01 02 01 03"), r("10", "43 01 04 00 00 00 00"), r("10", "43 01 01 00 00 00 00")],
      "stored",
      { can: false },
    );
    expect(groups).toEqual([{ ecu: "10", dtcs: ["P0101", "P0102", "P0103", "P0104"] }]);
  });

  it("keeps negative responses per ECU instead of failing the whole read", () => {
    const groups = groupDtcsByEcu([r("7E8", "43 00"), r("7E9", "7F 03 11")], "stored", { can: true });
    expect(groups).toEqual([
      { ecu: "7E8", dtcs: [] },
      { ecu: "7E9", dtcs: [], negativeResponse: 0x11 },
    ]);
  });

  it("reports malformed payloads per ECU", () => {
    const groups = groupDtcsByEcu([r("7E8", "43 05 01")], "stored", { can: true });
    expect(groups[0]).toMatchObject({ ecu: "7E8", dtcs: [], error: expect.stringContaining("DTC") });
  });

  it("ignores responses for other services", () => {
    expect(groupDtcsByEcu([r("7E8", "41 0C 1A F8")], "stored", { can: true })).toEqual([]);
  });
});

describe("describeDtc", () => {
  it.each([
    ["P0301", { system: "powertrain", scope: "sae" }],
    ["P1234", { system: "powertrain", scope: "manufacturer" }],
    ["P2096", { system: "powertrain", scope: "sae" }],
    ["P3000", { system: "powertrain", scope: "manufacturer" }],
    ["P3400", { system: "powertrain", scope: "sae" }],
    ["C0035", { system: "chassis", scope: "sae" }],
    ["C1201", { system: "chassis", scope: "manufacturer" }],
    ["B2799", { system: "body", scope: "manufacturer" }],
    ["U0100", { system: "network", scope: "sae" }],
    ["U3000", { system: "network", scope: "sae" }],
  ])("%s", (code, expected) => {
    expect(describeDtc(code)).toEqual({ code, ...expected });
  });

  it("rejects malformed codes", () => {
    expect(() => describeDtc("X0301")).toThrow(RangeError);
    expect(() => describeDtc("P4301")).toThrow(RangeError);
    expect(() => describeDtc("P03")).toThrow(RangeError);
  });
});

describe("describeEcu", () => {
  it("gives typical roles for standard OBD addresses, flagged as unverified", () => {
    expect(describeEcu("7E8")).toEqual({ ecu: "7E8", index: 0, typicalRole: "engine", verified: false });
    expect(describeEcu("7E9")).toEqual({
      ecu: "7E9",
      index: 1,
      typicalRole: "transmission",
      verified: false,
    });
    expect(describeEcu("7EC")).toEqual({ ecu: "7EC", index: 4, typicalRole: null, verified: false });
    expect(describeEcu("18DAF110")).toEqual({
      ecu: "18DAF110",
      index: null,
      typicalRole: "engine",
      verified: false,
    });
    expect(describeEcu("18DAF118")).toEqual({
      ecu: "18DAF118",
      index: null,
      typicalRole: "transmission",
      verified: false,
    });
    expect(describeEcu("123")).toEqual({ ecu: "123", index: null, typicalRole: null, verified: false });
  });
});

describe("Mode 04 (clear DTCs)", () => {
  it("builds the request", () => {
    expect(buildClearDtcRequest()).toEqual(Uint8Array.of(0x04));
  });

  it("parses positive and negative responses per ECU", () => {
    expect(parseClearDtcResponse([r("7E8", "44"), r("7E9", "7F 04 22")])).toEqual([
      { ecu: "7E8", cleared: true },
      { ecu: "7E9", cleared: false, negativeResponse: 0x22 },
    ]);
    expect(parseClearDtcResponse([r("7E8", "41 00")])).toEqual([{ ecu: "7E8", cleared: false }]);
  });
});
