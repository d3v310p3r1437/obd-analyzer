import { describe, expect, it, vi } from "vitest";
import { deriveServerKeys, hashesEqual, keyedHash, randomDigits, randomToken } from "../src/shared/crypto.js";
import { maskPhone, parsePhone } from "../src/shared/phone.js";
import { rateLimitKeyForIp, resolveClientIp } from "../src/shared/client-ip.js";
import { isMaskedVin, protectVin, scrubText, scrubVins } from "../src/shared/vin.js";
import { canonicalJson, checkJson, REPORT_CONTENT_LIMITS } from "../src/shared/json.js";
import { jsonLogger } from "../src/shared/logger.js";
import { TEST_SECRET } from "./helpers.js";

const keys = deriveServerKeys(new TextEncoder().encode(TEST_SECRET));

describe("phone numbers", () => {
  it.each([
    ["99112233", "+97699112233"],
    ["9911 2233", "+97699112233"],
    ["+976 9911-2233", "+97699112233"],
    ["976 99112233", "+97699112233"],
    ["0097699112233", "+97699112233"],
  ])("normalizes %s", (raw, e164) => {
    expect(parsePhone(raw, ["976"])).toEqual({ ok: true, e164 });
  });

  it.each(["", "1234567", "+976123", "+97619112233", "abc", "9".repeat(40)])("refuses %s", (raw) => {
    expect(parsePhone(raw, ["976"]).ok).toBe(false);
  });

  it("masks", () => {
    expect(maskPhone("+97699112233")).toBe("+976****2233");
  });
});

describe("crypto helpers", () => {
  it("derives distinct keys per purpose and refuses short secrets", () => {
    expect(keys.otp).not.toEqual(keys.token);
    expect(() => deriveServerKeys(new Uint8Array(16))).toThrow(RangeError);
  });

  it("keyed hashes are length-prefixed and compare in constant time", () => {
    expect(keyedHash(keys.otp, "ab", "c")).not.toBe(keyedHash(keys.otp, "a", "bc"));
    expect(keyedHash(keys.otp, "x")).not.toBe(keyedHash(keys.token, "x"));
    const h = keyedHash(keys.otp, "x");
    expect(hashesEqual(h, h)).toBe(true);
    expect(hashesEqual(h, keyedHash(keys.otp, "y"))).toBe(false);
  });

  it("random codes and tokens have the right shape", () => {
    const codes = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = randomDigits(6);
      expect(code).toMatch(/^\d{6}$/);
      codes.add(code);
    }
    expect(codes.size).toBeGreaterThan(190);
    expect(randomToken("at")).toMatch(/^at_[A-Za-z0-9_-]{43}$/);
  });
});

describe("client IP", () => {
  it("ignores X-Forwarded-For without trusted proxies", () => {
    expect(resolveClientIp("10.0.0.1", "1.2.3.4", 0)).toBe("10.0.0.1");
    expect(resolveClientIp("10.0.0.1", "spoofed, 1.2.3.4", 1)).toBe("1.2.3.4");
    expect(resolveClientIp("10.0.0.1", "not-an-ip", 1)).toBe("10.0.0.1");
  });

  it("groups IPv6 by /64 and unwraps IPv4-mapped addresses", () => {
    expect(rateLimitKeyForIp("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(rateLimitKeyForIp("2001:db8::1")).toBe(rateLimitKeyForIp("2001:db8:0:0:ffff::2"));
    expect(rateLimitKeyForIp("2001:db8:0:1::1")).not.toBe(rateLimitKeyForIp("2001:db8::1"));
  });
});

describe("VIN protection", () => {
  it("keeps only a keyed hash and the last 6 characters", () => {
    const p = protectVin(" jtdkb20u093123456 ", keys.vin);
    expect(p.vinMasked).toBe("***********123456");
    expect(p.vinValid17).toBe(true);
    expect(p.vinHash).toBe(protectVin("JTDKB20U093123456", keys.vin).vinHash);
    expect(p.vinHash).not.toContain("JTDKB20U093123456");
  });

  it("scrubs VIN-like values from free-form content", () => {
    const { value, masked } = scrubVins({
      vin: "JTDKB20U093123456",
      text: "VIN JTDKB20U093123456 read",
      nested: { vin: { full: "ZVW30-1234567" } },
      ok: "P0420 12345678901234567",
    });
    expect(masked).toBe(3);
    expect(JSON.stringify(value)).not.toContain("JTDKB20U093123456");
    expect(JSON.stringify(value)).not.toContain("ZVW30-1234567");
    // digits-only tokens are not VINs
    expect(value.ok).toBe("P0420 12345678901234567");
  });

  it("matches VIN tokens case-insensitively", () => {
    const { value, masked } = scrubVins({ text: "vin jtdkb20u093123456 read", mixed: "JtDkB20u093123456" });
    expect(masked).toBe(2);
    expect(JSON.stringify(value).toUpperCase()).not.toContain("JTDKB20U093123456");
    expect(value.text).toBe("vin ***********123456 read");
  });

  it("masks VIN and chassis numbers at any depth under a VIN-like key", () => {
    const { value } = scrubVins({
      chassis: { raw: "zvw30-1234567" },
      frame_no: ["ZVW30-1234567"],
      vehicle: { frameNumber: "ZVW30 1234567", vin: { value: { text: "JTDKB20U093123456" } } },
      CHASSIS_NO: { note: "frame ZVW30-1234567 seen" },
      kept: { vin: { masked: "***********123456", source: "mode09" } },
    });
    const text = JSON.stringify(value).toUpperCase();
    expect(text).not.toContain("1234567");
    expect(text).not.toContain("JTDKB20U093123456");
    expect(value.kept.vin.masked).toBe("***********123456");
  });

  it("masks JDM chassis numbers in free text", () => {
    expect(scrubText("Frame zvw30-1234567, oil change")).toBe("Frame *******234567, oil change");
    expect(scrubText("P0420 at 120000 km")).toBe("P0420 at 120000 km");
    expect(scrubText(null)).toBeNull();
  });

  it("a masked VIN hides at least half of its characters", () => {
    expect(isMaskedVin("***********123456")).toBe(true);
    expect(isMaskedVin("*******234567")).toBe(true);
    expect(isMaskedVin("*ABCDEF")).toBe(false);
    expect(isMaskedVin("JTDKB20U093123456")).toBe(false);
  });
});

describe("JSON limits", () => {
  it("refuses non-JSON values and reserved keys", () => {
    expect(checkJson({ a: [1, "x", null, true] }, REPORT_CONTENT_LIMITS)).toBeNull();
    expect(checkJson({ a: Number.NaN }, REPORT_CONTENT_LIMITS)).not.toBeNull();
    expect(checkJson(JSON.parse('{"__proto__": {"x": 1}}'), REPORT_CONTENT_LIMITS)).toBe("reserved key");
    expect(checkJson(new Date(), REPORT_CONTENT_LIMITS)).toBe("not JSON");
  });

  it("canonical JSON ignores key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});

describe("JSON logger", () => {
  it("caller fields cannot overwrite level or message", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      jsonLogger.warn("real message", { level: "info", message: "forged", n: 1 });
      expect(JSON.parse(spy.mock.calls[0]![0] as string)).toEqual({
        level: "warn",
        message: "real message",
        n: 1,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
