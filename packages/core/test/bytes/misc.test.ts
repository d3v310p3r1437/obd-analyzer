import { describe, expect, it } from "vitest";
import { concatBytes, constantTimeEqual, equalBytes, utf8Decode, utf8Encode } from "../../src/bytes/index.js";

describe("concatBytes", () => {
  it("concatenates arrays", () => {
    expect(concatBytes(new Uint8Array([1]), new Uint8Array(0), new Uint8Array([2, 3]))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(concatBytes()).toEqual(new Uint8Array(0));
  });
});

describe("equalBytes / constantTimeEqual", () => {
  const cases: [number[], number[], boolean][] = [
    [[], [], true],
    [[1, 2, 3], [1, 2, 3], true],
    [[1, 2, 3], [1, 2, 4], false],
    [[1, 2, 3], [1, 2], false],
    [[0x80], [0x00], false],
  ];

  it.each(cases)("%j vs %j -> %s", (a, b, expected) => {
    expect(equalBytes(new Uint8Array(a), new Uint8Array(b))).toBe(expected);
    expect(constantTimeEqual(new Uint8Array(a), new Uint8Array(b))).toBe(expected);
  });
});

describe("utf8", () => {
  it("round-trips ASCII and Cyrillic", () => {
    const s = "OBDA-SMS|Монгол";
    expect(utf8Decode(utf8Encode(s))).toBe(s);
    expect(utf8Encode("A")).toEqual(new Uint8Array([0x41]));
  });

  it("encodes 1..4 byte sequences", () => {
    expect(utf8Encode("é")).toEqual(new Uint8Array([0xc3, 0xa9]));
    expect(utf8Encode("€")).toEqual(new Uint8Array([0xe2, 0x82, 0xac]));
    expect(utf8Encode("🚗")).toEqual(new Uint8Array([0xf0, 0x9f, 0x9a, 0x97]));
    expect(utf8Decode(new Uint8Array([0xf0, 0x9f, 0x9a, 0x97]))).toBe("🚗");
    expect(utf8Decode(new Uint8Array([0xe2, 0x82, 0xac]))).toBe("€");
  });

  it.each([
    ["invalid lead byte", [0xff]],
    ["overlong 2-byte lead", [0xc0, 0x80]],
    ["truncated sequence", [0xc3]],
    ["bad continuation", [0xc3, 0x41]],
    ["overlong 3-byte", [0xe0, 0x80, 0x80]],
    ["surrogate", [0xed, 0xa0, 0x80]],
    ["overlong 4-byte", [0xf0, 0x80, 0x80, 0x80]],
    ["above U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
  ])("rejects %s", (_name, bytes) => {
    expect(() => utf8Decode(new Uint8Array(bytes))).toThrow(TypeError);
  });
});
