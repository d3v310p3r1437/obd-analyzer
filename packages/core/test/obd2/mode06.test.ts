import { describe, expect, it } from "vitest";
import { hexToBytes } from "../../src/bytes/index.js";
import {
  MONITOR_GROUPS,
  decodeMode06Response,
  decodeMonitorTest,
  describeMonitor,
  describeTest,
  groupMonitorTestsByEcu,
  isSupportedRangeId,
  lookupUnitScaling,
  parseMode06Records,
  parseSupportedMids,
} from "../../src/obd2/index.js";

const r = (ecu: string, h: string) => ({ ecu, payload: hexToBytes(h.replace(/\s+/g, "")) });
const bytes = (h: string) => hexToBytes(h.replace(/\s+/g, ""));

describe("lookupUnitScaling", () => {
  it("returns standard unsigned and signed entries", () => {
    expect(lookupUnitScaling(0x0b)).toEqual({
      id: 0x0b,
      signed: false,
      scale: 0.001,
      offset: 0,
      unit: "V",
      known: true,
    });
    expect(lookupUnitScaling(0x16)).toMatchObject({ signed: false, scale: 0.1, offset: -40, unit: "°C" });
    expect(lookupUnitScaling(0x96)).toMatchObject({ signed: true, scale: 0.1, offset: 0, unit: "°C" });
  });

  it("flags only entries that a second source (scapy) does not confirm", () => {
    const pythonObdOnly = [0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x41, 0x87, 0x99, 0xad, 0xae, 0xfc];
    for (const id of pythonObdOnly) {
      expect(lookupUnitScaling(id)).toMatchObject({ id, known: true, unverified: true });
    }
    const confirmed = [0x07, 0x2b, 0x2c, 0x2d, 0x2e, 0x32, 0xb1, 0xfd, 0xfe];
    for (const id of confirmed) {
      expect(lookupUnitScaling(id).known).toBe(true);
      expect("unverified" in lookupUnitScaling(id)).toBe(false);
    }
  });

  it("labels lambda and air/fuel ratio units", () => {
    expect([0x1e, 0x1f, 0x33].map((id) => lookupUnitScaling(id).unit)).toEqual([
      "lambda",
      "A/F ratio",
      "lambda",
    ]);
  });

  it("keeps unknown IDs raw; signedness follows the 0x80 split", () => {
    expect(lookupUnitScaling(0x50)).toEqual({
      id: 0x50,
      signed: false,
      scale: 1,
      offset: 0,
      unit: "raw",
      known: false,
    });
    expect(lookupUnitScaling(0xc5)).toMatchObject({ signed: true, unit: "raw", known: false });
  });
});

describe("describeMonitor / describeTest", () => {
  it("names standard MIDs in mn and en", () => {
    expect(describeMonitor(0x01)).toMatchObject({
      key: "o2_b1s1",
      name: {
        mn: "Хүчилтөрөгчийн мэдрэгч — эгнээ 1, мэдрэгч 1",
        en: "Oxygen sensor monitor bank 1 sensor 1",
      },
      scope: "sae",
      known: true,
    });
    expect(describeMonitor(0x10).key).toBe("o2_b4s4");
    expect(describeMonitor(0x21).key).toBe("catalyst_b1");
    expect(describeMonitor(0x21).group).toBe(MONITOR_GROUPS.catalyst);
    expect(describeMonitor(0x31).key).toBe("egr_b1");
    expect(describeMonitor(0x3c).key).toBe("evap_0020");
    expect(describeMonitor(0x3d).group?.key).toBe("evap");
    expect(describeMonitor(0x45).key).toBe("o2_heater_b2s1");
    expect(describeMonitor(0x74).key).toBe("secondary_air_4");
    expect(describeMonitor(0x86).key).toBe("boost_b2");
    expect(describeMonitor(0xa1).key).toBe("misfire_general");
    expect(describeMonitor(0xa2).key).toBe("misfire_cyl1");
    expect(describeMonitor(0xad).key).toBe("misfire_cyl12");
    expect(describeMonitor(0xb1).key).toBe("pm_filter_b2");
  });

  it("keeps reserved and manufacturer MIDs with known: false", () => {
    expect(describeMonitor(0x11)).toEqual({
      mid: 0x11,
      key: "mid_11",
      name: { mn: "Монитор 11", en: "Monitor 11" },
      group: null,
      scope: "sae",
      known: false,
    });
    expect(describeMonitor(0xe1)).toMatchObject({ key: "mid_e1", scope: "manufacturer", known: false });
  });

  it("names standard TIDs; 80-FF are manufacturer tests", () => {
    expect(describeTest(0x05)).toMatchObject({ key: "rich_to_lean_time", scope: "sae", known: true });
    expect(describeTest(0x0b)).toMatchObject({ key: "misfire_ewma", known: true });
    expect(describeTest(0x0d)).toMatchObject({ key: "tid_0d", scope: "sae", known: false });
    expect(describeTest(0x85)).toMatchObject({
      key: "tid_85",
      name: { en: "Manufacturer test 85" },
      scope: "manufacturer",
      known: false,
    });
  });
});

describe("parseMode06Records", () => {
  it("splits 9-byte records", () => {
    expect(parseMode06Records(bytes("A2 0B 24 0003 0000 FFFF  A2 0C 24 0005 0000 FFFF"))).toEqual([
      { mid: 0xa2, tid: 0x0b, unitId: 0x24, value: 3, min: 0, max: 0xffff },
      { mid: 0xa2, tid: 0x0c, unitId: 0x24, value: 5, min: 0, max: 0xffff },
    ]);
  });

  it("rejects partial records", () => {
    expect(() => parseMode06Records(bytes("01 01 0B 01C2 0000"))).toThrow(RangeError);
  });
});

describe("decodeMonitorTest", () => {
  it("scales an unsigned value and checks the limits", () => {
    const t = decodeMonitorTest({ mid: 0x01, tid: 0x07, unitId: 0x0b, value: 450, min: 0, max: 400 });
    expect(t).toMatchObject({
      monitor: { key: "o2_b1s1" },
      test: { key: "min_voltage" },
      unit: "V",
      unitKnown: true,
      value: 0.45,
      min: 0,
      max: 0.4,
      raw: { value: 450, min: 0, max: 400 },
      passed: false,
      likelyNotCompleted: false,
    });
  });

  it("sign-extends signed IDs before comparing", () => {
    // -10 within [-20, 0]; an unsigned compare would fail it.
    const t = decodeMonitorTest({ mid: 0x21, tid: 0x81, unitId: 0x81, value: 0xfff6, min: 0xffec, max: 0 });
    expect(t.raw).toEqual({ value: -10, min: -20, max: 0 });
    expect(t.passed).toBe(true);
    const temp = decodeMonitorTest({
      mid: 0x61,
      tid: 0x81,
      unitId: 0x96,
      value: 0xff38,
      min: 0xfe0c,
      max: 0x01f4,
    });
    expect([temp.value, temp.min, temp.max, temp.unit]).toEqual([-20, -50, 50, "°C"]);
  });

  it("applies offsets without floating point noise", () => {
    const t = decodeMonitorTest({ mid: 0x01, tid: 0x01, unitId: 0x16, value: 650, min: 0, max: 0xffff });
    expect(t.value).toBe(25);
    expect(t.min).toBe(-40);
    const pct = decodeMonitorTest({ mid: 0x81, tid: 0x80, unitId: 0x39, value: 32768 + 125, min: 0, max: 0 });
    expect(pct.value).toBe(1.25);
    const mv = decodeMonitorTest({ mid: 0x01, tid: 0x01, unitId: 0x0a, value: 3, min: 0, max: 0 });
    expect(mv.value).toBe(0.366);
  });

  it("returns raw values for unknown unit IDs", () => {
    const t = decodeMonitorTest({ mid: 0xe1, tid: 0x90, unitId: 0xc5, value: 0xfffe, min: 0xfffd, max: 5 });
    expect(t).toMatchObject({
      unit: "raw",
      unitKnown: false,
      value: -2,
      min: -3,
      max: 5,
      passed: true,
      monitor: { known: false },
      test: { known: false },
    });
  });

  it("flags all-zero results as likely not completed", () => {
    const t = decodeMonitorTest({ mid: 0x21, tid: 0x80, unitId: 0x01, value: 0, min: 0, max: 0 });
    expect(t.passed).toBe(true);
    expect(t.likelyNotCompleted).toBe(true);
  });
});

describe("decodeMode06Response", () => {
  it("decodes several records of one MID", () => {
    const out = decodeMode06Response(bytes("46 A2 0B 24 0003 0000 FFFF A2 0C 24 0005 0000 0004"));
    expect(out.map((t) => [t.monitor.key, t.test.key, t.value, t.passed])).toEqual([
      ["misfire_cyl1", "misfire_ewma", 3, true],
      ["misfire_cyl1", "misfire_count", 5, false],
    ]);
  });

  it("rejects supported-MID answers, other services and bad lengths", () => {
    expect(() => decodeMode06Response(bytes("46 00 C0000001"))).toThrow(RangeError);
    expect(() => decodeMode06Response(bytes("41 0C 1AF8"))).toThrow(RangeError);
    expect(() => decodeMode06Response(bytes("46 01 01 0B 01C2 0000 03"))).toThrow(RangeError);
  });

  it("rejects an answer without test records", () => {
    expect(() => decodeMode06Response(bytes("46"))).toThrow(RangeError);
    expect(() => decodeMode06Response(bytes("46 01"))).toThrow(RangeError);
  });
});

describe("parseSupportedMids", () => {
  it("decodes one bitmap including the next-range marker", () => {
    expect(parseSupportedMids(bytes("46 00 C0 00 00 01"), { can: true })).toEqual([0x01, 0x02, 0x20]);
  });

  it("decodes several base/bitmap pairs in one answer", () => {
    expect(parseSupportedMids(bytes("46 00 80000001 20 80000000"), { can: true })).toEqual([
      0x01, 0x20, 0x21,
    ]);
  });

  it("drops the E0 range's bit past FF", () => {
    expect(parseSupportedMids(bytes("46 E0 80000001"), { can: true })).toEqual([0xe1]);
  });

  it("rejects malformed answers", () => {
    expect(() => parseSupportedMids(bytes("46 00 C0 00 00"), { can: true })).toThrow(RangeError);
    expect(() => parseSupportedMids(bytes("46 00 C0000001 21 00000000"), { can: true })).toThrow(RangeError);
    expect(() => parseSupportedMids(bytes("46 01 C0000001"), { can: true })).toThrow(RangeError);
  });

  it("non-CAN: takes the last 4 bytes as the bitmap", () => {
    expect(parseSupportedMids(bytes("46 00 00 C0 00 00 00"), { can: false })).toEqual([0x01, 0x02]);
  });

  it("isSupportedRangeId", () => {
    expect([0x00, 0x20, 0xe0, 0x21, 0x100].map(isSupportedRangeId)).toEqual([true, true, true, false, false]);
  });
});

describe("groupMonitorTestsByEcu", () => {
  const can = { can: true };

  it("groups supported MIDs and results per ECU, sorted", () => {
    const out = groupMonitorTestsByEcu(
      [
        { request: 0x00, responses: [r("7E9", "46 00 40000000"), r("7E8", "46 00 C0000001")] },
        { request: 0x20, responses: [r("7E8", "46 20 80000000")] },
        {
          request: 0x01,
          responses: [r("7E8", "46 01 01 0B 01C2 0000 0384"), r("7E9", "7F 06 31")],
        },
        { request: 0x02, responses: [r("7E8", "46 02 07 0B 0050 0000 0064"), r("7E9", "7F 06 22")] },
        { request: 0x21, responses: [r("7E8", "46 21 80 81 FFF6 FFEC 0000")] },
      ],
      can,
    );
    expect(out.map((e) => e.ecu)).toEqual(["7E8", "7E9"]);
    const [ecm, tcm] = out as [(typeof out)[0], (typeof out)[0]];
    expect(ecm.supportedMids).toEqual([0x01, 0x02, 0x21]);
    expect(ecm.tests.map((t) => [t.monitor.mid, t.test.tid, t.value, t.passed])).toEqual([
      [0x01, 0x01, 0.45, true],
      [0x02, 0x07, 0.08, true],
      [0x21, 0x80, -10, true],
    ]);
    expect(ecm.issues).toEqual([]);
    // 7E9 never listed MID 01, so its 7F to 06 01 is noise; MID 02 it did list.
    expect(tcm.supportedMids).toEqual([0x02]);
    expect(tcm.tests).toEqual([]);
    expect(tcm.issues).toEqual([{ mid: 0x02, negativeResponse: 0x22 }]);
  });

  it("keeps a malformed message as an issue and the rest of the ECU's results", () => {
    const out = groupMonitorTestsByEcu(
      [
        { request: 0x00, responses: [r("7E8", "46 00 C0000000")] },
        { request: 0x01, responses: [r("7E8", "46 01 01 0B 01C2 0000")] },
        { request: 0x02, responses: [r("7E8", "46 02 07 0B 0050 0000 0064")] },
      ],
      can,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.tests).toHaveLength(1);
    expect(out[0]!.issues).toEqual([
      { mid: 0x01, error: "invalid Mode 06 response: Mode 06 data length 7 is not a multiple of 9" },
    ]);
  });

  it("records an answer without test records as an issue", () => {
    const out = groupMonitorTestsByEcu(
      [
        { request: 0x00, responses: [r("7E8", "46 00 C0000000")] },
        { request: 0x01, responses: [r("7E8", "46")] },
        { request: 0x02, responses: [r("7E8", "46 02")] },
      ],
      can,
    );
    expect(out[0]!.tests).toEqual([]);
    expect(out[0]!.issues).toEqual([
      { mid: 0x01, error: "invalid Mode 06 response: Mode 06 response has no test records" },
      { mid: 0x02, error: "invalid Mode 06 response: Mode 06 response has no test records" },
    ]);
  });

  it("drops a record whose MID is not the requested one and records an issue", () => {
    const out = groupMonitorTestsByEcu(
      [
        { request: 0x00, responses: [r("7E8", "46 00 C0000000")] },
        { request: 0x01, responses: [r("7E8", "46 01 01 0B 01C2 0000 0384 02 07 0B 0050 0000 0064")] },
      ],
      can,
    );
    expect(out[0]!.tests.map((t) => [t.monitor.mid, t.test.tid])).toEqual([[0x01, 0x01]]);
    expect(out[0]!.issues).toEqual([
      { mid: 0x01, error: "record for MID 0x02 in answer to MID 0x01; dropped" },
    ]);
  });

  it("records a 7F to the supported-MID request and a bad bitmap", () => {
    const out = groupMonitorTestsByEcu(
      [{ request: 0x00, responses: [r("7E8", "7F 06 11"), r("7E9", "46 00 C000")] }],
      can,
    );
    expect(out[0]).toEqual({
      ecu: "7E8",
      supportedMids: [],
      tests: [],
      rawRecords: [],
      issues: [{ mid: 0, negativeResponse: 0x11 }],
    });
    expect(out[1]!.issues[0]!.error).toContain("not 1 + 5n");
  });

  it("ignores other services", () => {
    expect(groupMonitorTestsByEcu([{ request: 0x00, responses: [r("7E8", "41 00 BE3EB811")] }], can)).toEqual(
      [],
    );
  });

  it("non-CAN: keeps answers raw", () => {
    const out = groupMonitorTestsByEcu(
      [
        { request: 0x00, responses: [r("10", "46 00 00 C0 00 00 00")] },
        { request: 0x01, responses: [r("10", "46 01 01 0123 0456")] },
      ],
      { can: false },
    );
    expect(out).toEqual([
      {
        ecu: "10",
        supportedMids: [0x01, 0x02],
        tests: [],
        rawRecords: [{ tid: 0x01, data: bytes("01 0123 0456") }],
        issues: [],
      },
    ]);
  });
});
