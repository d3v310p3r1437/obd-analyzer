import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import { DecodeError, decodePid, formatPid } from "../src/decode.js";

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
