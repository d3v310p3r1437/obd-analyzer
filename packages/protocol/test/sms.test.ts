import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import {
  encodeSms,
  encodeSmsReply,
  isHighRiskSmsCode,
  parseSms,
  parseSmsReply,
  verifySms,
  verifySmsReply,
  type KidRecord,
  type SmsCode,
  type SmsReplyStatus,
} from "../src/index.js";
import { smsVectors as tv } from "./vectors.js";

const kUser = hexToBytes(tv.K_user_hex);

function lookup(record: Partial<KidRecord> = {}) {
  return (kid: string): KidRecord | undefined =>
    kid === tv.kid ? { key: kUser, lastCtr: 0, revoked: false, ...record } : undefined;
}

describe("encodeSms", () => {
  it.each(tv.vectors)("$cmd ctr=$ctr matches golden vector", (v) => {
    expect(encodeSms(kUser, tv.device_id, { cmd: v.cmd as SmsCode, kid: tv.kid, ctr: v.ctr, ts: v.ts })).toBe(
      v.sms,
    );
  });

  it("fits in one GSM-7 SMS", () => {
    for (const v of tv.vectors) expect(v.sms.length).toBeLessThanOrEqual(160);
  });

  it("rejects invalid fields", () => {
    const ok = { cmd: "LCK" as SmsCode, kid: tv.kid, ctr: 1, ts: 0 };
    expect(() => encodeSms(kUser, tv.device_id, { ...ok, cmd: "XYZ" as SmsCode })).toThrow(RangeError);
    expect(() => encodeSms(kUser, tv.device_id, { ...ok, kid: "BAD" })).toThrow(RangeError);
    expect(() => encodeSms(kUser, tv.device_id, { ...ok, ctr: -1 })).toThrow(RangeError);
    expect(() => encodeSms(kUser, tv.device_id, { ...ok, ctr: 2 ** 32 })).toThrow(RangeError);
    expect(() => encodeSms(kUser, tv.device_id, { ...ok, ts: 1.5 })).toThrow(RangeError);
    expect(() => encodeSms(kUser, "bad|id", ok)).toThrow(RangeError);
    expect(() => encodeSms(kUser.slice(0, 16), tv.device_id, ok)).toThrow(RangeError);
  });

  it("refuses ts = 0 for the high-risk commands UNL and EST (spec §10.6)", () => {
    const base = { kid: tv.kid, ctr: 1, ts: 0 };
    expect(() => encodeSms(kUser, tv.device_id, { ...base, cmd: "UNL" })).toThrow(RangeError);
    expect(() => encodeSms(kUser, tv.device_id, { ...base, cmd: "EST" })).toThrow(RangeError);
    expect(isHighRiskSmsCode("UNL") && isHighRiskSmsCode("EST")).toBe(true);
    for (const cmd of ["STA", "GPS", "LCK", "MFD", "MUF", "ESP"] as const) {
      expect(isHighRiskSmsCode(cmd)).toBe(false);
      expect(encodeSms(kUser, tv.device_id, { ...base, cmd })).toMatch(new RegExp(`^1\\.${cmd}\\.`));
    }
    expect(encodeSms(kUser, tv.device_id, { ...base, cmd: "UNL", ts: 1727600200 })).toMatch(/^1\.UNL\./);
  });
});

describe("parseSms", () => {
  it("parses a valid message", () => {
    expect(parseSms(tv.vectors[0]!.sms)).toEqual({
      ver: 1,
      cmd: "LCK",
      kid: tv.kid,
      ctr: 142,
      ts: 1727600000,
      body: "1.LCK.7f3a1.142.1727600000",
      mac: "8pzbS0LaU3lMGvKVZPf5Cg",
    });
  });

  it("returns null for garbage", () => {
    expect(parseSms("hello")).toBeNull();
  });
});

describe("verifySms (device check order: format -> kid -> MAC -> ctr -> time)", () => {
  it.each(tv.vectors)("accepts golden vector $cmd", (v) => {
    const r = verifySms(v.sms, { deviceId: tv.device_id, lookupKid: lookup(), clockTrusted: false, now: 0 });
    expect(r).toMatchObject({ ok: true, sms: { cmd: v.cmd, ctr: v.ctr, ts: v.ts, kid: tv.kid } });
  });

  it.each(tv.negative_vectors)("$name -> $expect", (v) => {
    const r = verifySms(v.sms, {
      deviceId: tv.device_id,
      lookupKid: lookup({ lastCtr: v.context.last_ctr, revoked: v.context.revoked }),
      clockTrusted: v.context.clock_trusted,
      now: v.context.now,
    });
    expect(r.ok ? "OK" : r.reason).toBe(v.expect);
  });

  it("does not mutate state: caller persists lastCtr before executing", () => {
    const rec: KidRecord = { key: kUser, lastCtr: 141, revoked: false };
    const ctx = { deviceId: tv.device_id, lookupKid: () => rec, clockTrusted: false, now: 0 };
    expect(verifySms(tv.vectors[0]!.sms, ctx).ok).toBe(true);
    expect(rec.lastCtr).toBe(141);
  });
});

describe("SMS replies", () => {
  it.each(tv.reply_vectors)("encodes $cmd $status $data", (v) => {
    expect(
      encodeSmsReply(kUser, tv.device_id, {
        cmd: v.cmd as SmsCode,
        ctr: v.ctr,
        status: v.status as SmsReplyStatus,
        data: v.data,
      }),
    ).toBe(v.sms);
  });

  it("uses '-' for empty data", () => {
    expect(encodeSmsReply(kUser, tv.device_id, { cmd: "LCK", ctr: 142, status: "OK" })).toBe(
      tv.reply_vectors[0]!.sms,
    );
  });

  it.each(tv.reply_vectors)("verifies $cmd $status", (v) => {
    expect(verifySmsReply(v.sms, kUser, tv.device_id)).toEqual({
      ok: true,
      reply: { cmd: v.cmd, ctr: v.ctr, status: v.status, data: v.data },
    });
  });

  it.each(tv.negative_reply_vectors)("$name -> $expect", (v) => {
    const r = verifySmsReply(v.sms, kUser, tv.device_id);
    expect(r.ok ? "OK" : r.reason).toBe(v.expect);
  });

  it("parseSmsReply keeps dots inside data", () => {
    expect(parseSmsReply(tv.reply_vectors[2]!.sms)?.data).toBe("47.9184,106.9177");
  });

  it("rejects invalid reply fields on encode", () => {
    const ok = { cmd: "GPS" as SmsCode, ctr: 1, status: "OK" as SmsReplyStatus };
    expect(() => encodeSmsReply(kUser, tv.device_id, { ...ok, data: "a b" })).toThrow(RangeError);
    expect(() => encodeSmsReply(kUser, tv.device_id, { ...ok, data: "" })).toThrow(RangeError);
    expect(() => encodeSmsReply(kUser, tv.device_id, { ...ok, status: "NOPE" as SmsReplyStatus })).toThrow(
      RangeError,
    );
    expect(() => encodeSmsReply(kUser, tv.device_id, { ...ok, data: "x".repeat(200) })).toThrow(RangeError);
  });
});
