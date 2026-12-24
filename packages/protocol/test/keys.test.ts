import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@obda/core";
import { deriveUserKey, userKeyInfo } from "../src/index.js";
import { smsVectors as tv } from "./vectors.js";

describe("deriveUserKey (HKDF-SHA256)", () => {
  it("matches the spec vector", () => {
    expect(bytesToHex(deriveUserKey(hexToBytes(tv.K_dev_hex), tv.user_id, tv.epoch))).toBe(tv.K_user_hex);
  });

  it.each(tv.key_derivation)("matches vector user=$user_id epoch=$epoch gen=$gen", (v) => {
    expect(bytesToHex(deriveUserKey(hexToBytes(tv.K_dev_hex), v.user_id, v.epoch, v.gen))).toBe(v.K_user_hex);
    if (v.info !== undefined) expect(userKeyInfo(v.user_id, v.epoch, v.gen)).toBe(v.info);
  });

  it("gen 0 is the original derivation; every other gen is another key", () => {
    const kDev = hexToBytes(tv.K_dev_hex);
    const original = bytesToHex(deriveUserKey(kDev, tv.user_id, tv.epoch));
    expect(bytesToHex(deriveUserKey(kDev, tv.user_id, tv.epoch, 0))).toBe(original);
    expect(original).toBe(tv.K_user_hex);
    expect(bytesToHex(deriveUserKey(kDev, tv.user_id, tv.epoch, 1))).not.toBe(original);
    expect(userKeyInfo("u", 1)).toBe("sms|u|1");
    expect(userKeyInfo("u", 1, 2)).toBe("sms|u|1|2");
    expect(tv.key_derivation.some((v) => (v.gen ?? 0) > 0)).toBe(true);
  });

  it("rejects bad inputs", () => {
    const kDev = hexToBytes(tv.K_dev_hex);
    expect(() => deriveUserKey(kDev.slice(0, 31), "u", 1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "a|b", 1)).toThrow(RangeError); // '|' would make info ambiguous
    expect(() => deriveUserKey(kDev, "", 1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", -1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 1.5)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 2 ** 32)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 1, -1)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 1, 2 ** 32)).toThrow(RangeError);
    expect(() => deriveUserKey(kDev, "u", 1, 0.5)).toThrow(RangeError);
  });
});
