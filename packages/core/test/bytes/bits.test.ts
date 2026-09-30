import { describe, expect, it } from "vitest";
import { getBit, getBits, readBitsMsb, testBitMsb } from "../../src/bytes/index.js";

describe("getBit / getBits (LSB = bit 0)", () => {
  it("reads single bits", () => {
    expect(getBit(0b1000_0001, 0)).toBe(true);
    expect(getBit(0b1000_0001, 7)).toBe(true);
    expect(getBit(0b1000_0001, 1)).toBe(false);
  });

  it("extracts fields", () => {
    expect(getBits(0b1011_0110, 1, 3)).toBe(0b011);
    expect(getBits(0xabcd, 4, 8)).toBe(0xbc);
    expect(getBits(0xffffffff, 0, 32)).toBe(0xffffffff);
    expect(getBits(0x80000000, 31, 1)).toBe(1);
  });

  it("rejects invalid ranges", () => {
    expect(() => getBit(1, -1)).toThrow(RangeError);
    expect(() => getBit(1, 32)).toThrow(RangeError);
    expect(() => getBits(1, 0, 0)).toThrow(RangeError);
    expect(() => getBits(1, 30, 3)).toThrow(RangeError);
    expect(() => getBits(-1, 0, 1)).toThrow(RangeError);
    expect(() => getBits(2 ** 32, 0, 1)).toThrow(RangeError);
  });
});

describe("MSB-first bit access over byte arrays (OBD PID bitmaps)", () => {
  // Mode 01 PID 00 response BE 1F A8 13: PID 0x01 is bit 0 (MSB of first byte).
  const bitmap = new Uint8Array([0xbe, 0x1f, 0xa8, 0x13]);

  it("tests individual bits", () => {
    expect(testBitMsb(bitmap, 0)).toBe(true); // PID 01
    expect(testBitMsb(bitmap, 1)).toBe(false); // PID 02
    expect(testBitMsb(bitmap, 0x0c - 1)).toBe(true); // PID 0C
    expect(testBitMsb(bitmap, 31)).toBe(true); // PID 20
  });

  it("reads multi-bit fields across byte boundaries", () => {
    expect(readBitsMsb(bitmap, 0, 8)).toBe(0xbe);
    expect(readBitsMsb(bitmap, 4, 8)).toBe(0xe1);
    expect(readBitsMsb(bitmap, 0, 32)).toBe(0xbe1fa813);
  });

  it("rejects out-of-range access", () => {
    expect(() => testBitMsb(bitmap, 32)).toThrow(RangeError);
    expect(() => testBitMsb(bitmap, -1)).toThrow(RangeError);
    expect(() => readBitsMsb(bitmap, 30, 3)).toThrow(RangeError);
    expect(() => readBitsMsb(bitmap, 0, 33)).toThrow(RangeError);
    expect(() => readBitsMsb(bitmap, 0, 0)).toThrow(RangeError);
  });
});
