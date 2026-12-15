import { describe, expect, it } from "vitest";
import { decodeSignal, decodeValue } from "../src/decode.js";
import { signal } from "./fixtures.js";

const bytes = (...b: number[]) => new Uint8Array(b);

describe("decodeValue", () => {
  it("u8 with scale, bias and unit", () => {
    expect(
      decodeValue({ type: "u8", offset: 2, scale: 2, bias: -40, unit: "°C" }, bytes(0x62, 0x01, 50)),
    ).toEqual({
      kind: "scalar",
      value: 60,
      unit: "°C",
    });
  });

  it("u8 without scale/bias/unit leaves the raw value and no unit key", () => {
    const v = decodeValue({ type: "u8", offset: 0 }, bytes(0xff));
    expect(v).toEqual({ kind: "scalar", value: 255 });
    expect("unit" in v).toBe(false);
  });

  it("u16be", () => {
    expect(decodeValue({ type: "u16be", offset: 1, scale: 0.25 }, bytes(0x41, 0x1a, 0xf8))).toEqual({
      kind: "scalar",
      value: 1726,
    });
  });

  it("s16be is signed", () => {
    expect(decodeValue({ type: "s16be", offset: 0 }, bytes(0xff, 0xfe))).toEqual({
      kind: "scalar",
      value: -2,
    });
    expect(decodeValue({ type: "s16be", offset: 0 }, bytes(0x80, 0x00))).toEqual({
      kind: "scalar",
      value: -32768,
    });
    expect(decodeValue({ type: "s16be", offset: 0 }, bytes(0x7f, 0xff))).toEqual({
      kind: "scalar",
      value: 32767,
    });
  });

  it("u32be stays unsigned", () => {
    expect(decodeValue({ type: "u32be", offset: 1 }, bytes(0, 0xff, 0xff, 0xff, 0xff))).toEqual({
      kind: "scalar",
      value: 0xffffffff,
    });
    expect(decodeValue({ type: "u32be", offset: 0, scale: 0.5 }, bytes(0, 0, 1, 0))).toEqual({
      kind: "scalar",
      value: 128,
    });
  });

  it("bits extracts a field (bit 0 = LSB)", () => {
    expect(decodeValue({ type: "bits", offset: 0, bit: 7 }, bytes(0x80))).toEqual({
      kind: "scalar",
      value: 1,
    });
    expect(decodeValue({ type: "bits", offset: 0, bit: 0 }, bytes(0x80))).toEqual({
      kind: "scalar",
      value: 0,
    });
    expect(decodeValue({ type: "bits", offset: 1, bit: 2, length: 3 }, bytes(0, 0b0011_0100))).toEqual({
      kind: "scalar",
      value: 0b101,
    });
    expect(() => decodeValue({ type: "bits", offset: 0, bit: 6, length: 4 }, bytes(0xff))).toThrow(
      RangeError,
    );
  });

  it("array_u16be (spec example shape: offset 2 after 61 81)", () => {
    const payload = bytes(0x61, 0x81, 0x00, 0x20, 0x01, 0x00, 0xff, 0xff);
    expect(decodeValue({ type: "array_u16be", offset: 2, count: 3, scale: 0.5, unit: "V" }, payload)).toEqual(
      {
        kind: "array",
        values: [16, 128, 32767.5],
        unit: "V",
      },
    );
  });

  it("formula reads A..D from the offset", () => {
    expect(decodeValue({ type: "formula", offset: 3, expr: "A-40" }, bytes(0x62, 0xf4, 0x05, 130))).toEqual({
      kind: "scalar",
      value: 90,
    });
    expect(
      decodeValue(
        { type: "formula", offset: 2, expr: "(A*256+B)/4", unit: "rpm" },
        bytes(0x41, 0x0c, 0x1a, 0xf8),
      ),
    ).toEqual({ kind: "scalar", value: 1726, unit: "rpm" });
  });

  it("throws RangeError when the payload is too short", () => {
    expect(() => decodeValue({ type: "u8", offset: 3 }, bytes(1, 2, 3))).toThrow(RangeError);
    expect(() => decodeValue({ type: "u16be", offset: 2 }, bytes(1, 2, 3))).toThrow(RangeError);
    expect(() => decodeValue({ type: "s16be", offset: 0 }, bytes(1))).toThrow(RangeError);
    expect(() => decodeValue({ type: "u32be", offset: 0 }, bytes(1, 2, 3))).toThrow(RangeError);
    expect(() => decodeValue({ type: "bits", offset: 1, bit: 0 }, bytes(1))).toThrow(RangeError);
    expect(() => decodeValue({ type: "array_u16be", offset: 0, count: 2 }, bytes(1, 2, 3))).toThrow(
      RangeError,
    );
    expect(() => decodeValue({ type: "formula", offset: 1, expr: "A*256+B" }, bytes(1, 2))).toThrow(
      RangeError,
    );
  });

  it("throws RangeError for a non-finite formula result", () => {
    expect(() => decodeValue({ type: "formula", offset: 0, expr: "A/B" }, bytes(1, 0))).toThrow(RangeError);
    expect(() => decodeValue({ type: "formula", offset: 0, expr: "1/(A/B)" }, bytes(1, 0))).toThrow(
      RangeError,
    );
  });
});

describe("decodeSignal", () => {
  it("decodes a profile signal (unverified signals are fine for reads)", () => {
    const s = signal();
    expect(s.verified).toBe(false);
    expect(decodeSignal(s, bytes(0x62, 0xf4, 0x05, 0x7b))).toEqual({ kind: "scalar", value: 83, unit: "°C" });
  });
});
