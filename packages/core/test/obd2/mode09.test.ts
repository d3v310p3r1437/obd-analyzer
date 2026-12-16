import { describe, expect, it } from "vitest";
import { hexToBytes, utf8Encode } from "../../src/bytes/index.js";
import {
  MODE09_PIDS,
  assembleMode09,
  decodeCalids,
  decodeCvns,
  decodeEcuName,
  decodeVin,
  maskVin,
  readMode09,
} from "../../src/obd2/index.js";

const r = (ecu: string, h: string) => ({ ecu, payload: hexToBytes(h) });
const ascii = (s: string) => Array.from(utf8Encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
const VIN = "1D4GP00R55B123456";

describe("assembleMode09", () => {
  it("CAN: strips 49 PID NODI", () => {
    const out = assembleMode09([r("7E8", `49 02 01 ${ascii(VIN)}`)], 0x02, { can: true });
    expect(out).toEqual([{ ecu: "7E8", count: 1, data: utf8Encode(VIN) }]);
  });

  it("non-CAN: orders messages by sequence number and concatenates 4-byte chunks", () => {
    const v = ascii(VIN); // 34 hex chars; padded with 3 NULs in front = 20 bytes = 5 messages
    const padded = "000000" + v;
    const chunk = (i: number) => padded.slice(i * 8, i * 8 + 8);
    const msgs = [3, 1, 5, 2, 4].map((n) => r("10", `49 02 0${n} ${chunk(n - 1)}`));
    const out = assembleMode09(msgs, 0x02, { can: false });
    expect(out).toHaveLength(1);
    expect(out[0]!.ecu).toBe("10");
    expect(decodeVin(out[0]!.data)).toMatchObject({ vin: VIN, valid17: true });
  });

  it("groups several ECUs, ignores other PIDs/services, keeps negative responses", () => {
    const out = assembleMode09(
      [
        r("7E9", "49 0A 01 " + ascii("TCM-TransmissionCtl")),
        r("7E8", "41 0C 1A F8"),
        r("7EA", "7F 09 12"),
        r("7E8", "49 04 00"),
      ],
      0x0a,
      { can: true },
    );
    expect(out.map((o) => [o.ecu, o.negativeResponse])).toEqual([
      ["7E9", undefined],
      ["7EA", 0x12],
    ]);
  });

  it("rejects truncated non-CAN messages", () => {
    expect(assembleMode09([r("10", "49 02 01 00")], 0x02, { can: false })[0]).toMatchObject({
      error: expect.any(String),
    });
  });
});

describe("decodeVin", () => {
  it("valid 17-character VIN", () => {
    expect(decodeVin(utf8Encode(VIN))).toEqual({ vin: VIN, valid17: true });
  });

  it("strips NUL and space padding on both sides", () => {
    expect(decodeVin(hexToBytes("000000" + ascii(VIN) + "2000"))).toEqual({ vin: VIN, valid17: true });
  });

  it("keeps JDM chassis numbers but flags them as not a 17-character VIN", () => {
    expect(decodeVin(utf8Encode("ZVW30-1234567\0\0\0\0"))).toEqual({ vin: "ZVW30-1234567", valid17: false });
  });

  it("flags I/O/Q and non-printable characters", () => {
    expect(decodeVin(utf8Encode("1D4GP00R55B12345O")).valid17).toBe(false);
    expect(decodeVin(hexToBytes("31FF32")).vin).toBe("1?2");
  });

  it("empty -> null", () => {
    expect(decodeVin(hexToBytes("000000"))).toEqual({ vin: null, valid17: false });
  });
});

describe("maskVin (logging, CLAUDE.md rule 6)", () => {
  it("keeps only the last 6 characters", () => {
    expect(maskVin(VIN)).toBe("***********123456");
    expect(maskVin("ZVW30-1234567")).toBe("*******234567");
    expect(maskVin("12345")).toBe("*****");
    expect(maskVin(null)).toBe("(none)");
  });

  it("always hides at least half of a short chassis number", () => {
    expect(maskVin("ABCDEFG")).toBe("****EFG");
    expect(maskVin("AE86-123")).toBe("****-123");
    expect(maskVin("ABCDEFGHIJKL")).toBe("******GHIJKL");
  });
});

describe("CALID / CVN / ECU name", () => {
  it("CALIDs are 16-byte ASCII blocks padded with NUL", () => {
    const data = hexToBytes(ascii("JMB*36761500") + "00000000" + ascii("JMB*47872611") + "00000000");
    expect(decodeCalids(data)).toEqual(["JMB*36761500", "JMB*47872611"]);
    expect(() => decodeCalids(hexToBytes("4142"))).toThrow(RangeError);
  });

  it("CVNs are 4-byte values shown as hex", () => {
    expect(decodeCvns(hexToBytes("17 91 BC 82 16 E0 62 BE"))).toEqual(["1791BC82", "16E062BE"]);
    expect(() => decodeCvns(hexToBytes("17 91"))).toThrow(RangeError);
  });

  it("ECU name: 4-char acronym, '-', 15-char name", () => {
    expect(decodeEcuName(utf8Encode("ECM\0-EngineControl\0\0\0"))).toEqual({
      acronym: "ECM",
      name: "EngineControl",
      raw: "ECM-EngineControl",
    });
    expect(decodeEcuName(utf8Encode("TCM-TransmissionCtl"))).toEqual({
      acronym: "TCM",
      name: "TransmissionCtl",
      raw: "TCM-TransmissionCtl",
    });
    expect(decodeEcuName(utf8Encode("WEIRDNAME"))).toEqual({
      acronym: null,
      name: "WEIRDNAME",
      raw: "WEIRDNAME",
    });
  });
});

describe("readMode09 (assemble + decode per ECU)", () => {
  it("vin / calid / cvn / ecu_name", () => {
    const can = { can: true };
    expect(readMode09([r("7E8", `49 02 01 ${ascii(VIN)}`)], "vin", can)).toEqual([
      { ecu: "7E8", value: { vin: VIN, valid17: true } },
    ]);
    expect(readMode09([r("7E8", `49 04 01 ${ascii("CAL1")}${"00".repeat(12)}`)], "calid", can)).toEqual([
      { ecu: "7E8", value: ["CAL1"] },
    ]);
    expect(readMode09([r("7E8", "49 06 01 12 34 56 78")], "cvn", can)).toEqual([
      { ecu: "7E8", value: ["12345678"] },
    ]);
    expect(readMode09([r("7E8", `49 0A 01 ${ascii("ECM-EngineControl")}000000`)], "ecu_name", can)).toEqual([
      { ecu: "7E8", value: { acronym: "ECM", name: "EngineControl", raw: "ECM-EngineControl" } },
    ]);
  });

  it("reports decode errors and negative responses per ECU", () => {
    const out = readMode09([r("7E8", "49 06 01 12 34"), r("7E9", "7F 09 31")], "cvn", { can: true });
    expect(out).toEqual([
      { ecu: "7E8", error: expect.stringContaining("CVN") },
      { ecu: "7E9", negativeResponse: 0x31 },
    ]);
  });

  it("exposes the PID numbers", () => {
    expect(MODE09_PIDS).toEqual({ supported: 0x00, vin: 0x02, calid: 0x04, cvn: 0x06, ecu_name: 0x0a });
  });
});
