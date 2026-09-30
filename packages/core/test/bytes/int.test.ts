import { describe, expect, it } from "vitest";
import {
  readU16BE,
  readU16LE,
  readU32BE,
  readU32LE,
  readU8,
  u16BE,
  u16LE,
  u32BE,
  u32LE,
} from "../../src/bytes/index.js";

const b = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a]);

describe("read integers", () => {
  it("reads u8", () => {
    expect(readU8(b, 4)).toBe(0x9a);
    expect(readU8(b)).toBe(0x12);
  });

  it("reads u16 BE/LE with default and explicit offset", () => {
    expect(readU16BE(b)).toBe(0x1234);
    expect(readU16LE(b)).toBe(0x3412);
    expect(readU16BE(b, 3)).toBe(0x789a);
    expect(readU16LE(b, 3)).toBe(0x9a78);
  });

  it("reads u32 BE/LE without sign overflow", () => {
    expect(readU32BE(b, 1)).toBe(0x3456789a);
    expect(readU32LE(b, 1)).toBe(0x9a785634);
    expect(readU32BE(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toBe(0xffffffff);
    expect(readU32LE(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toBe(0xffffffff);
  });

  it("throws RangeError when out of bounds", () => {
    expect(() => readU8(b, 5)).toThrow(RangeError);
    expect(() => readU16BE(b, 4)).toThrow(RangeError);
    expect(() => readU16LE(b, -1)).toThrow(RangeError);
    expect(() => readU32BE(b, 2)).toThrow(RangeError);
    expect(() => readU32LE(b, 1.5)).toThrow(RangeError);
  });
});

describe("encode integers", () => {
  it("encodes u16", () => {
    expect(u16BE(0x1234)).toEqual(new Uint8Array([0x12, 0x34]));
    expect(u16LE(0x1234)).toEqual(new Uint8Array([0x34, 0x12]));
    expect(u16BE(0)).toEqual(new Uint8Array([0, 0]));
    expect(u16BE(0xffff)).toEqual(new Uint8Array([0xff, 0xff]));
  });

  it("encodes u32", () => {
    expect(u32BE(0x12345678)).toEqual(new Uint8Array([0x12, 0x34, 0x56, 0x78]));
    expect(u32LE(0x12345678)).toEqual(new Uint8Array([0x78, 0x56, 0x34, 0x12]));
    expect(u32BE(0xffffffff)).toEqual(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  });

  it("rejects out-of-range or non-integer values", () => {
    expect(() => u16BE(0x10000)).toThrow(RangeError);
    expect(() => u16LE(-1)).toThrow(RangeError);
    expect(() => u32BE(0x100000000)).toThrow(RangeError);
    expect(() => u32LE(1.5)).toThrow(RangeError);
    expect(() => u32BE(Number.NaN)).toThrow(RangeError);
  });
});
