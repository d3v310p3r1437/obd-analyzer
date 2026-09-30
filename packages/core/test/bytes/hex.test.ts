import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "../../src/bytes/index.js";

describe("hexToBytes", () => {
  it("parses lower and upper case", () => {
    expect(hexToBytes("00ff10Ab")).toEqual(new Uint8Array([0x00, 0xff, 0x10, 0xab]));
  });

  it("ignores whitespace (ELM327 style responses)", () => {
    expect(hexToBytes("41 0C 1A F8\r\n")).toEqual(new Uint8Array([0x41, 0x0c, 0x1a, 0xf8]));
  });

  it("returns empty array for empty input", () => {
    expect(hexToBytes("")).toEqual(new Uint8Array(0));
    expect(hexToBytes("  ")).toEqual(new Uint8Array(0));
  });

  it("rejects odd length", () => {
    expect(() => hexToBytes("abc")).toThrow(RangeError);
  });

  it("rejects non-hex characters", () => {
    expect(() => hexToBytes("0g")).toThrow(RangeError);
    expect(() => hexToBytes("0x10")).toThrow(RangeError);
  });
});

describe("bytesToHex", () => {
  it("encodes lower case without separator by default", () => {
    expect(bytesToHex(new Uint8Array([0x00, 0x0f, 0xa0, 0xff]))).toBe("000fa0ff");
  });

  it("supports upper case and separator", () => {
    expect(bytesToHex(new Uint8Array([0x41, 0x0c]), { upper: true, separator: " " })).toBe("41 0C");
  });

  it("encodes empty array", () => {
    expect(bytesToHex(new Uint8Array(0))).toBe("");
  });

  it("round-trips all byte values", () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(hexToBytes(bytesToHex(all))).toEqual(all);
  });
});
