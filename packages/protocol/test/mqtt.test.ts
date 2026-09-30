import { describe, expect, it } from "vitest";
import { hexToBytes } from "@obda/core";
import {
  CanonicalJsonError,
  canonicalJson,
  commandPayloadSchema,
  signCommand,
  verifyCommand,
  type CommandPayload,
} from "../src/index.js";
import { mqttVectors as tv } from "./vectors.js";

const sk = hexToBytes(tv.server_sk_hex);
const pk = hexToBytes(tv.server_pk_hex);

describe("canonicalJson", () => {
  it.each(tv.canonical_json)("matches reference for case %#", (v) => {
    expect(canonicalJson(v.input)).toBe(v.canonical);
  });

  it.each(tv.vectors)("payload $payload.cmd canonicalises like the reference", (v) => {
    expect(canonicalJson(v.payload)).toBe(v.canonical);
  });

  it.each([
    ["float", { a: 1.5 }],
    ["unsafe integer", { a: 2 ** 53 }],
    ["NaN", { a: Number.NaN }],
    ["undefined", { a: undefined }],
    ["function", { a: () => 1 }],
    ["bigint", { a: 1n }],
    ["non-ASCII key", { ключ: 1 }],
    ["key with space", { "a b": 1 }],
    ["lone surrogate", { a: "\ud800" }],
    ["Date", { a: new Date(0) }],
    ["negative zero", { a: -0 }],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it("rejects cycles", () => {
    const a: Record<string, unknown> = {};
    a["self"] = a;
    expect(() => canonicalJson(a)).toThrow(CanonicalJsonError);
  });
});

describe("signCommand", () => {
  it.each(tv.vectors)("$payload.cmd signature matches reference (Ed25519 is deterministic)", (v) => {
    const env = signCommand(commandPayloadSchema.parse(v.payload), sk);
    expect(env.sig).toBe(v.sig);
    expect(canonicalJson(env)).toBe(v.envelope);
  });

  it("refuses to sign an invalid payload", () => {
    const bad = { ...tv.vectors[0]!.payload, cmd: "RAW_CAN" } as unknown as CommandPayload;
    expect(() => signCommand(bad, sk)).toThrow();
  });
});

describe("verifyCommand (device check order: signature -> device_id -> counter -> time)", () => {
  it.each(tv.vectors)("accepts reference envelope $payload.cmd", (v) => {
    const r = verifyCommand(JSON.parse(v.envelope), {
      publicKey: pk,
      deviceId: "OBDA0000000001",
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r).toEqual({ ok: true, payload: v.payload });
  });

  it.each(tv.negative_vectors)("$name -> $expect", (v) => {
    const r = verifyCommand(v.envelope, {
      publicKey: pk,
      deviceId: v.context.device_id,
      lastCtr: v.context.last_ctr,
      clockTrusted: v.context.clock_trusted,
      now: v.context.now,
    });
    expect(r.ok ? "OK" : r.reason).toBe(v.expect);
  });

  it("accepts a JSON string envelope", () => {
    const r = verifyCommand(tv.vectors[0]!.envelope, {
      publicKey: pk,
      deviceId: "OBDA0000000001",
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r.ok).toBe(true);
  });

  it("returns FORMAT for invalid JSON text", () => {
    const r = verifyCommand("{not json", {
      publicKey: pk,
      deviceId: "OBDA0000000001",
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r).toEqual({ ok: false, reason: "FORMAT" });
  });

  it("rejects when verifying with the wrong public key", () => {
    const r = verifyCommand(JSON.parse(tv.vectors[0]!.envelope), {
      publicKey: hexToBytes(tv.other_pk_hex),
      deviceId: "OBDA0000000001",
      lastCtr: 0,
      clockTrusted: false,
      now: 0,
    });
    expect(r).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });
});
