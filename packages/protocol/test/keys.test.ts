import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@obda/core";
import { deriveUserKey } from "../src/index.js";
import { smsVectors as tv } from "./vectors.js";

describe("deriveUserKey (HKDF-SHA256)", () => {
  it("matches the spec vector", () => {
    expect(bytesToHex(deriveUserKey(hexToBytes(tv.K_dev_hex), tv.user_id, tv.epoch))).toBe(tv.K_user_hex);
  });

  it.each(tv.key_derivation)("matches vector user=$user_id epoch=$epoch", (v) => {
    expect(bytesToHex(deriveUserKey(hexToBytes(tv.K_dev_hex), v.user_id, v.epoch))).toBe(v.K_user_hex);
  });

  it("rejects bad inputs", () => {
    const kDev = hexToBytes(tv.K_dev_hex);
    expect(() => deriveUserKey(kDev.slice(0, 31), "u", 1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "a|b", 1)).toThrow(RangeError); // '|' would make info ambiguous
    expect(() => deriveUserKey(kDev, "", 1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", -1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 1.5)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 2 ** 32)).toThrow(RangeError);
  });
});
