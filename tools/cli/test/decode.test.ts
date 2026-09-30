import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import { decodeDtcs, decodePid, decodeVin } from "../src/decode.js";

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

describe("decodeDtcs", () => {
  it("decodes CAN Mode 03 with count byte", () => {
    expect(decodeDtcs(hexToBytes("43 02 03 01 04 20"))).toEqual(["P0301", "P0420"]);
  });

  it("handles all four systems", () => {
    expect(decodeDtcs(hexToBytes("43 04 00 01 52 34 80 01 FF FF"))).toEqual([
      "P0001",
      "C1234",
      "B0001",
      "U3FFF",
    ]);
  });

  it("returns empty for no DTCs", () => {
    expect(decodeDtcs(hexToBytes("4300"))).toEqual([]);
  });

  it("rejects malformed payloads", () => {
    expect(() => decodeDtcs(hexToBytes("4102"))).toThrow();
    expect(() => decodeDtcs(hexToBytes("430203"))).toThrow();
  });
});

describe("decodePid", () => {
  it("decodes coolant, rpm, speed", () => {
    expect(decodePid(hexToBytes("410582"))).toEqual({
      pid: 0x05,
      name: "Хөдөлгүүрийн хөргөлтийн шингэний температур",
      value: 90,
      unit: "°C",
    });
    expect(decodePid(hexToBytes("410C1AF8"))).toEqual({
      pid: 0x0c,
      name: "Хөдөлгүүрийн эргэлт",
      value: 1726,
      unit: "эрг/мин",
    });
    expect(decodePid(hexToBytes("410D2A"))).toEqual({
      pid: 0x0d,
      name: "Машины хурд",
      value: 42,
      unit: "км/ц",
    });
  });

  it("decodes the supported-PID bitmap", () => {
    expect(decodePid(hexToBytes("410008180000"))).toEqual({
      pid: 0x00,
      name: "Дэмжигдсэн PID 01-20",
      value: [0x05, 0x0c, 0x0d],
      unit: "",
    });
  });

  it("returns raw hex for PIDs it does not know yet", () => {
    expect(decodePid(hexToBytes("412F80"))).toEqual({ pid: 0x2f, name: "PID 2F", value: "80", unit: "raw" });
  });

  it("rejects wrong service or truncated data", () => {
    expect(() => decodePid(hexToBytes("490201"))).toThrow();
    expect(() => decodePid(hexToBytes("410C1A"))).toThrow();
  });
});
