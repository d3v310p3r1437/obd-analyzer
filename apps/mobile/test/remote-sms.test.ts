import { hexToBytes } from "@obda/core";
import { smsCodeToCommand, type SmsCode } from "@obda/protocol";
import { describe, expect, it } from "vitest";
import {
  SMS_COMMANDS,
  U32_MAX,
  checkSmsReply,
  createSmsSigner,
  parseCounterValue,
  parseSmsCredential,
  reserveCounter,
  serializeSmsCredential,
  smsTimestamp,
  storeKey,
  type SmsCounterStore,
  type SmsCredential,
} from "../src/remote/sms";
import { requireStepUp, smsPurpose } from "../src/remote/step-up";
import { fakeStepUp, memoryCounterStore, memoryKeyStore, smsVectors } from "./remote-fixtures";

const DEVICE = smsVectors.device_id;
const CREDENTIAL: SmsCredential = { kid: smsVectors.kid, key: hexToBytes(smsVectors.K_user_hex) };
const PROMPT = { message: "confirm", cancelLabel: "cancel" };

async function smsProof(command: string, at: number) {
  const gate = await requireStepUp(fakeStepUp(), smsPurpose(DEVICE, command), PROMPT, () => at);
  if (!gate.ok) throw new Error("step-up failed");
  return gate.proof;
}

describe("SMS building against docs/specs/test-vectors/sms-v1.json", () => {
  for (const v of smsVectors.vectors) {
    const command = smsCodeToCommand(v.cmd as SmsCode);
    it(`${v.cmd} ctr=${v.ctr}`, async () => {
      // The phone's clock at signing time; ts 0 in a vector = the phone has no trusted clock.
      const nowMs = v.ts === 0 ? 0 : v.ts * 1000;
      const counters = memoryCounterStore({ [`${DEVICE}.${smsVectors.kid}`]: v.ctr - 1 });
      const signer = createSmsSigner({
        keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
        counters,
        now: () => nowMs,
        timeCounterFloor: false, // the vectors' counters are below their timestamps
      });
      const result = await signer.sign(DEVICE, command, await smsProof(command, nowMs));
      if (!SMS_COMMANDS.includes(command)) {
        // ENGINE_START has no garage acknowledgement field over SMS (SECURITY.md §2 proposal 4).
        expect(result).toEqual({ ok: false, error: "not_allowed" });
        expect(counters.values.get(`${DEVICE}.${smsVectors.kid}`)).toBe(v.ctr - 1);
        return;
      }
      expect(result).toEqual({ ok: true, text: v.sms, ctr: v.ctr, kid: smsVectors.kid });
      expect(counters.values.get(`${DEVICE}.${smsVectors.kid}`)).toBe(v.ctr);
    });
  }

  it("never offers ENGINE_START over SMS", () => {
    expect(SMS_COMMANDS).not.toContain("ENGINE_START");
  });
});

describe("SMS signer gates", () => {
  const T = 1_727_600_000_000;

  it("refuses without a fresh step-up proof made for this SMS and spends no counter", async () => {
    const counters = memoryCounterStore();
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters,
      now: () => T,
    });
    expect(await signer.sign(DEVICE, "LOCK", null)).toEqual({ ok: false, error: "step_up_required" });
    const forOther = await smsProof("UNLOCK", T);
    expect(await signer.sign(DEVICE, "LOCK", forOther)).toEqual({ ok: false, error: "step_up_required" });
    const old = await smsProof("LOCK", T - 120_000);
    expect(await signer.sign(DEVICE, "LOCK", old)).toEqual({ ok: false, error: "step_up_required" });
    expect(counters.values.size).toBe(0);
  });

  it("uses a proof only once", async () => {
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters: memoryCounterStore(),
      now: () => T,
    });
    const proof = await smsProof("LOCK", T);
    expect((await signer.sign(DEVICE, "LOCK", proof)).ok).toBe(true);
    expect(await signer.sign(DEVICE, "LOCK", proof)).toEqual({ ok: false, error: "step_up_required" });
  });

  it("says 'not configured' when there is no K_user for the device", async () => {
    const signer = createSmsSigner({ keys: memoryKeyStore(), counters: memoryCounterStore(), now: () => T });
    expect(await signer.sign(DEVICE, "LOCK", await smsProof("LOCK", T))).toEqual({
      ok: false,
      error: "not_configured",
    });
  });

  it("refuses UNLOCK without a phone clock (device: ts = 0 is EXPIRED) and spends no counter", async () => {
    const counters = memoryCounterStore();
    const noClock = Date.UTC(2023, 0, 1);
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters,
      now: () => noClock,
    });
    expect(await signer.sign(DEVICE, "UNLOCK", await smsProof("UNLOCK", noClock))).toEqual({
      ok: false,
      error: "clock_unknown",
    });
    expect(counters.values.size).toBe(0);
    // A low-risk command still goes, with ts = 0 ("unknown").
    const lock = await signer.sign(DEVICE, "LOCK", await smsProof("LOCK", noClock));
    expect(lock).toMatchObject({ ok: true, ctr: 1 });
    expect(lock.ok && lock.text.split(".")[4]).toBe("0");
  });

  it("always puts a real ts into an UNLOCK SMS", async () => {
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters: memoryCounterStore(),
      now: () => T,
    });
    const r = await signer.sign(DEVICE, "UNLOCK", await smsProof("UNLOCK", T));
    expect(r.ok && r.text.split(".")[4]).toBe(String(T / 1000));
  });

  it("gives two quick SMS different, increasing counters", async () => {
    const counters = memoryCounterStore({ [`${DEVICE}.${smsVectors.kid}`]: 10 });
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters,
      now: () => T,
    });
    const [a, b] = await Promise.all([
      signer.sign(DEVICE, "LOCK", await smsProof("LOCK", T)),
      signer.sign(DEVICE, "STATUS", await smsProof("STATUS", T)),
    ]);
    // The counter is at least the phone's unix seconds (command-protocol §9.2), then counts on.
    const t = Math.floor(T / 1000);
    expect(a).toMatchObject({ ok: true, ctr: t });
    expect(b).toMatchObject({ ok: true, ctr: t + 1 });
  });

  it("counts on from a stored counter above the time, and from last + 1 without a trusted clock", async () => {
    const counters = memoryCounterStore({ [`${DEVICE}.${smsVectors.kid}`]: 4_000_000_000 });
    const signer = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters,
      now: () => T,
    });
    expect(await signer.sign(DEVICE, "LOCK", await smsProof("LOCK", T))).toMatchObject({
      ctr: 4_000_000_001,
    });
    const noClock = memoryCounterStore({ [`${DEVICE}.${smsVectors.kid}`]: 10 });
    const early = createSmsSigner({
      keys: memoryKeyStore({ [DEVICE]: CREDENTIAL }),
      counters: noClock,
      now: () => 0,
    });
    expect(await early.sign(DEVICE, "LOCK", await smsProof("LOCK", 0))).toMatchObject({ ctr: 11 });
  });
});

describe("counter reservation", () => {
  it("starts at 1 and stores the counter before the SMS is built", async () => {
    const store = memoryCounterStore();
    expect(await reserveCounter(store, DEVICE, "k1")).toEqual({ ok: true, ctr: 1 });
    expect(await reserveCounter(store, DEVICE, "k1")).toEqual({ ok: true, ctr: 2 });
    expect(await reserveCounter(store, DEVICE, "k2")).toEqual({ ok: true, ctr: 1 });
    // With the phone's clock as the floor the counter jumps to the time, then counts on from there.
    expect(await reserveCounter(store, DEVICE, "k3", 1_766_000_000)).toEqual({
      ok: true,
      ctr: 1_766_000_000,
    });
    expect(await reserveCounter(store, DEVICE, "k3", 1_766_000_000)).toEqual({
      ok: true,
      ctr: 1_766_000_001,
    });
    expect(await reserveCounter(store, DEVICE, "k3", 1_765_000_000)).toEqual({
      ok: true,
      ctr: 1_766_000_002,
    });
    expect(await reserveCounter(store, DEVICE, "k3", 0)).toEqual({ ok: true, ctr: 1_766_000_003 });
  });

  it("stops at the u32 limit", async () => {
    const store = memoryCounterStore({ [`${DEVICE}.k1`]: U32_MAX });
    expect(await reserveCounter(store, DEVICE, "k1")).toEqual({ ok: false, error: "counter_exhausted" });
  });

  it("refuses when the store fails, does not keep the value or holds garbage", async () => {
    const failing: SmsCounterStore = {
      load: () => Promise.resolve(5),
      save: () => Promise.reject(new Error("keychain locked")),
    };
    expect(await reserveCounter(failing, DEVICE, "k1")).toEqual({ ok: false, error: "counter_store" });
    const forgetful: SmsCounterStore = { load: () => Promise.resolve(5), save: () => Promise.resolve() };
    expect(await reserveCounter(forgetful, DEVICE, "k1")).toEqual({ ok: false, error: "counter_store" });
    const garbage: SmsCounterStore = {
      load: () => Promise.resolve(Number.NaN),
      save: () => Promise.resolve(),
    };
    expect(await reserveCounter(garbage, DEVICE, "k1")).toEqual({ ok: false, error: "counter_store" });
  });

  it("parses stored counters strictly", () => {
    expect(parseCounterValue(null)).toBeNull();
    expect(parseCounterValue("0")).toBe(0);
    expect(parseCounterValue("4294967295")).toBe(U32_MAX);
    for (const bad of ["", "-1", "01", "1.5", "4294967296", "1e3", " 7"]) {
      expect(Number.isNaN(parseCounterValue(bad)), bad).toBe(true);
    }
  });
});

describe("K_user record and store keys", () => {
  it("round-trips and rejects malformed records", () => {
    const raw = serializeSmsCredential(CREDENTIAL);
    const back = parseSmsCredential(raw);
    expect(back?.kid).toBe(smsVectors.kid);
    expect(Array.from(back?.key ?? [])).toEqual(Array.from(CREDENTIAL.key));
    expect(parseSmsCredential(null)).toBeNull();
    expect(parseSmsCredential("{")).toBeNull();
    expect(parseSmsCredential(JSON.stringify({ v: 1, kid: "UPPER", key: "A".repeat(43) }))).toBeNull();
    expect(parseSmsCredential(JSON.stringify({ v: 2, kid: "k1", key: "A".repeat(43) }))).toBeNull();
    expect(() => serializeSmsCredential({ kid: "k1", key: new Uint8Array(16) })).toThrow();
  });

  it("builds secure-store keys only from safe parts", () => {
    expect(storeKey("obda.smskey.v1", "user-1", DEVICE)).toBe(`obda.smskey.v1.user-1.${DEVICE}`);
    expect(() => storeKey("obda.smskey.v1", "a/b")).toThrow();
    expect(() => storeKey("obda.smskey.v1", "")).toThrow();
  });

  it("uses ts = 0 when the phone clock cannot be trusted", () => {
    expect(smsTimestamp(Date.UTC(2023, 0, 1))).toBe(0);
    expect(smsTimestamp(1_727_600_000_123)).toBe(1_727_600_000);
    expect(smsTimestamp(Number.NaN)).toBe(0);
  });
});

describe("device reply SMS", () => {
  it("accepts the reply vectors for the matching pending SMS", () => {
    for (const r of smsVectors.reply_vectors) {
      const command = smsCodeToCommand(r.cmd as SmsCode);
      expect(checkSmsReply(r.sms, CREDENTIAL, DEVICE, { command, ctr: r.ctr })).toEqual({
        ok: true,
        status: r.status,
        data: r.data,
      });
    }
  });

  it("rejects a reply to another SMS, a forged reply and a malformed one", () => {
    const r = smsVectors.reply_vectors[0];
    if (!r) throw new Error("no reply vector");
    const command = smsCodeToCommand(r.cmd as SmsCode);
    expect(checkSmsReply(r.sms, CREDENTIAL, DEVICE, { command, ctr: r.ctr + 1 })).toEqual({
      ok: false,
      error: "mismatch",
    });
    for (const n of smsVectors.negative_reply_vectors) {
      if (n.expect === "OK") continue;
      const result = checkSmsReply(n.sms, CREDENTIAL, DEVICE, { command, ctr: r.ctr });
      expect(result, n.name).toEqual({ ok: false, error: n.expect === "BAD_MAC" ? "bad_mac" : "format" });
    }
  });
});
