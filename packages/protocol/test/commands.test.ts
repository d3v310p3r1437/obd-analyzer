import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import {
  COMMANDS,
  commandToSmsCode,
  isSmsCode,
  parseSmsReply,
  smsCodeToCommand,
  encodeSmsReply,
  verifyCommand,
  type SmsCode,
} from "../src/index.js";
import { mqttVectors, smsVectors } from "./vectors.js";

describe("command whitelist", () => {
  it("matches the spec table (8 commands)", () => {
    expect(COMMANDS.map((c) => `${c.code}:${c.sms}`)).toEqual([
      "STATUS:STA",
      "LOCATE:GPS",
      "LOCK:LCK",
      "UNLOCK:UNL",
      "MIRROR_FOLD:MFD",
      "MIRROR_UNFOLD:MUF",
      "ENGINE_START:EST",
      "ENGINE_STOP:ESP",
    ]);
  });

  it("maps both ways", () => {
    for (const c of COMMANDS) {
      expect(smsCodeToCommand(c.sms)).toBe(c.code);
      expect(commandToSmsCode(c.code)).toBe(c.sms);
    }
    expect(isSmsCode("LCK")).toBe(true);
    expect(isSmsCode("lck")).toBe(false);
  });
});

describe("edge cases", () => {
  it("reply encode rejects unknown cmd", () => {
    expect(() =>
      encodeSmsReply(hexToBytes(smsVectors.K_user_hex), smsVectors.device_id, {
        cmd: "RAW" as SmsCode,
        ctr: 1,
        status: "OK",
      }),
    ).toThrow(RangeError);
  });

  it("reply parse rejects empty and over-long text", () => {
    expect(parseSmsReply("")).toBeNull();
    expect(parseSmsReply(smsVectors.reply_vectors[0]!.sms + "A".repeat(200))).toBeNull();
  });

  it("verifyCommand treats a malformed public key as BAD_SIGNATURE", () => {
    const r = verifyCommand(mqttVectors.vectors[0]!.envelope, {
      publicKey: new Uint8Array(5),
      deviceId: "OBDA0000000001",
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });
});
