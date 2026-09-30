import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import { DecodeError, decodePid, decodeVin, formatPid } from "../src/decode.js";

describe("decodeVin", () => {
  it("decodes a Mode 09 PID 02 payload", () => {
    const payload = hexToBytes("4902013144344750303052353542313233343536");
    expect(decodeVin(payload)).toBe("1D4GP00R55B123456");
  });

  it("strips leading NUL padding used by some ECUs", () => {
    const payload = hexToBytes("4902010000" + "3144344750303052353542313233343536");
    expect(decodeVin(payload)).toBe("1D4GP00R55B123456");
  });

  it("rejects wrong service or length", () => {
    expect(() => decodeVin(hexToBytes("410C1AF8"))).toThrow();
    expect(() => decodeVin(hexToBytes("4902013132"))).toThrow();
  });
});

describe("decodePid + formatPid (formulas are tested in @obda/core)", () => {
  it.each([
    ["410582", "Хөргөлтийн шингэний температур: 90 °C"],
    ["410C1AF8", "Хөдөлгүүрийн эргэлт: 1726 эрг/мин"],
    ["410D2A", "Машины хурд: 42 км/ц"],
    ["410008180000", "Дэмжигдсэн PID 01-20: 05 0C 0D"],
    ["410000000000", "Дэмжигдсэн PID 01-20: (байхгүй)"],
    ["4114C8FF", "Хүчилтөрөгчийн мэдрэгч — эгнээ 1, мэдрэгч 1: voltage=1 В, trim=—"],
    ["410183076504", "MIL болон оношлогооны төлөв: mil=тийм, dtc_count=3, ignition=spark"],
    ["41D50102", "PID D5: 0102"],
  ])("%s -> %s", (h, text) => {
    expect(formatPid(decodePid(hexToBytes(h)))).toBe(text);
  });

  it("rejects wrong service or truncated data", () => {
    expect(() => decodePid(hexToBytes("490201"))).toThrow(DecodeError);
    expect(() => decodePid(hexToBytes("410C1A"))).toThrow(DecodeError);
  });
});
