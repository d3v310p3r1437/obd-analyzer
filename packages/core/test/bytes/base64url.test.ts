import { describe, expect, it } from "vitest";
import { base64urlDecode, base64urlEncode, hexToBytes, utf8Encode } from "../../src/bytes/index.js";

// RFC 4648 §10 test vectors (padding removed, url-safe alphabet).
const rfc: [string, string][] = [
  ["", ""],
  ["f", "Zg"],
  ["fo", "Zm8"],
  ["foo", "Zm9v"],
  ["foob", "Zm9vYg"],
  ["fooba", "Zm9vYmE"],
  ["foobar", "Zm9vYmFy"],
];

describe("base64url", () => {
  it.each(rfc)("encodes %j", (plain, encoded) => {
    expect(base64urlEncode(utf8Encode(plain))).toBe(encoded);
    expect(base64urlDecode(encoded)).toEqual(utf8Encode(plain));
  });

  it("uses url-safe alphabet", () => {
    const bytes = hexToBytes("fbff");
    expect(base64urlEncode(bytes)).toBe("-_8");
    expect(base64urlDecode("-_8")).toEqual(bytes);
  });

  it("round-trips all lengths", () => {
    for (let len = 0; len < 40; len++) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len) & 0xff);
      expect(base64urlDecode(base64urlEncode(bytes))).toEqual(bytes);
    }
  });

  it("rejects padding, standard alphabet and invalid characters", () => {
    expect(() => base64urlDecode("Zg==")).toThrow(RangeError);
    expect(() => base64urlDecode("+/8")).toThrow(RangeError);
    expect(() => base64urlDecode("Zm 9v")).toThrow(RangeError);
    expect(() => base64urlDecode("Zm9é")).toThrow(RangeError);
  });

  it("rejects impossible length (len % 4 == 1)", () => {
    expect(() => base64urlDecode("Zm9vY")).toThrow(RangeError);
  });

  it("rejects non-canonical trailing bits", () => {
    // "Zh" would decode to "f" with non-zero unused bits; canonical form is "Zg".
    expect(() => base64urlDecode("Zh")).toThrow(RangeError);
    expect(() => base64urlDecode("Zm9")).toThrow(RangeError);
  });
});
