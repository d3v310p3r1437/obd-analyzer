import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import {
  KID_TABLE_MAX_ENTRIES,
  KID_TABLE_MAX_ENVELOPE_BYTES,
  canonicalJson,
  kidTableAckSchema,
  kidTablePayloadSchema,
  signKidTable,
  verifyCommand,
  verifyKidTable,
  type KidTablePayload,
} from "../src/index.js";
import { kidTableVectors as tv, mqttVectors } from "./vectors.js";

const sk = hexToBytes(mqttVectors.server_sk_hex);
const pk = hexToBytes(tv.server_pk_hex);

describe("kid table (command-protocol §9)", () => {
  it("uses the command key and the firmware limits", () => {
    expect(tv.server_pk_hex).toBe(mqttVectors.server_pk_hex);
    expect(KID_TABLE_MAX_ENTRIES).toBe(tv.max_entries);
    expect(KID_TABLE_MAX_ENVELOPE_BYTES).toBe(tv.max_envelope_bytes);
  });

  it.each(tv.vectors)("$name: signature and canonical bytes match the reference", (v) => {
    const env = signKidTable(kidTablePayloadSchema.parse(v.payload), sk);
    expect(canonicalJson(env.payload)).toBe(v.canonical);
    expect(env.sig).toBe(v.sig);
    expect(canonicalJson(env)).toBe(v.envelope);
    expect(new TextEncoder().encode(v.envelope).length).toBeLessThanOrEqual(KID_TABLE_MAX_ENVELOPE_BYTES);
  });

  it.each(tv.vectors)("$name: accepted by a fresh device", (v) => {
    const r = verifyKidTable(v.envelope, {
      publicKey: pk,
      deviceId: "OBDA0000000001",
      currentVer: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r).toEqual({ ok: true, payload: v.payload });
  });

  it.each(tv.negative_vectors)("$name -> $expect", (v) => {
    const r = verifyKidTable(v.envelope, {
      publicKey: pk,
      deviceId: v.context.device_id,
      currentVer: v.context.cur_ver,
      clockTrusted: v.context.clock_trusted,
      now: v.context.now,
    });
    expect(r.ok ? "OK" : r.reason).toBe(v.expect);
  });

  it("a validly signed kid table is not a command", () => {
    const c = tv.as_command;
    const r = verifyCommand(c.envelope, {
      publicKey: pk,
      deviceId: c.context.device_id,
      lastCtr: c.context.last_ctr,
      clockTrusted: c.context.clock_trusted,
      now: c.context.now,
    });
    expect(r.ok ? "OK" : r.reason).toBe(c.expect);
  });

  it("refuses to sign a table the device would refuse", () => {
    const base = kidTablePayloadSchema.parse(tv.vectors[0]!.payload);
    const tooMany = {
      ...base,
      kids: Array.from({ length: 9 }, (_, i) => ({
        epoch: 1,
        kid: `k${i}`,
        revoked: false,
        role: "viewer" as const,
        user_id: `u_${i}`,
      })),
    };
    expect(() => signKidTable(tooMany, sk)).toThrow();
    expect(() => signKidTable({ ...base, table_ver: 0 }, sk)).toThrow();
    expect(() => signKidTable({ ...base, kids: [base.kids[0]!, base.kids[0]!] }, sk)).toThrow();
    expect(() => signKidTable({ ...base, type: "ota" } as unknown as KidTablePayload, sk)).toThrow();
  });

  it.each(tv.acks)("ack $json parses and is canonical", (a) => {
    const parsed = kidTableAckSchema.parse(JSON.parse(a.json));
    expect(parsed).toEqual(a.fields);
    expect(canonicalJson(parsed)).toBe(a.json);
  });

  it.each([
    [
      "reason without REJECTED",
      { cur_ver: 1, reason: "EXPIRED", status: "APPLIED", table_ver: 1, ts: 0, type: "kid_table", v: 1 },
    ],
    [
      "REJECTED without reason",
      { cur_ver: 1, status: "REJECTED", table_ver: 1, ts: 0, type: "kid_table", v: 1 },
    ],
    ["unknown status", { cur_ver: 1, status: "OK", table_ver: 1, ts: 0, type: "kid_table", v: 1 }],
    ["extra key", { cur_ver: 1, status: "APPLIED", table_ver: 1, ts: 0, type: "kid_table", v: 1, x: 1 }],
    ["missing ts", { cur_ver: 1, status: "APPLIED", table_ver: 1, type: "kid_table", v: 1 }],
  ])("rejects an ack with %s", (_name, ack) => {
    expect(kidTableAckSchema.safeParse(ack).success).toBe(false);
  });
});
