import { describe, expect, it } from "vitest";
import { base64Decode, base64Encode, utf8Encode } from "../../src/bytes/index.js";

// RFC 4648 §10 test vectors (standard alphabet, padded).
const rfc: [string, string][] = [
  ["", ""],
  ["f", "Zg=="],
  ["fo", "Zm8="],
  ["foo", "Zm9v"],
  ["foob", "Zm9vYg=="],
  ["fooba", "Zm9vYmE="],
  ["foobar", "Zm9vYmFy"],
];

describe("base64 (standard, padded)", () => {
  it.each(rfc)("encodes/decodes %j", (plain, encoded) => {
    expect(base64Encode(utf8Encode(plain))).toBe(encoded);
    expect(base64Decode(encoded)).toEqual(utf8Encode(plain));
  });

  it("uses + and /", () => {
    const bytes = Uint8Array.of(0xfb, 0xff, 0xbf);
    expect(base64Encode(bytes)).toBe("+/+/");
    expect(base64Decode("+/+/")).toEqual(bytes);
  });

  it("round-trips all lengths", () => {
    for (let len = 0; len < 40; len++) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 53 + len) & 0xff);
      expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
    }
  });

  it.each(["Zg", "Zg=", "Z===", "Zm9v=", "Zh==", "Zm9=", "-_8=", "Zm 9v", "Zg==Zg=="])(
    "rejects %j",
    (bad) => {
      expect(() => base64Decode(bad)).toThrow(RangeError);
    },
  );
});
