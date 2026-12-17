import { p256 } from "@noble/curves/nist.js";
import { base64urlDecode, base64urlEncode, utf8Encode } from "@obda/core";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { COMMAND_CODES } from "./commands.js";
import { U32_MAX } from "./validate.js";

// docs/specs/command-protocol.md §4

const u32 = z.number().int().min(0).max(U32_MAX);

export const commandPayloadSchema = z
  .strictObject({
    cmd: z.enum(COMMAND_CODES),
    cmd_id: z.uuid(),
    ctr: u32,
    device_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    expires_at: u32,
    issued_at: u32,
    kid: z.string().regex(/^[0-9a-z]{1,8}$/),
    params: z.record(
      z.string().regex(/^[a-z0-9_]{1,32}$/),
      z.union([z.string(), z.number().int(), z.boolean()]),
    ),
    v: z.literal(1),
  })
  .refine((p) => p.expires_at >= p.issued_at, { message: "expires_at before issued_at" });

export type CommandPayload = z.infer<typeof commandPayloadSchema>;

export interface CommandEnvelope {
  payload: CommandPayload;
  /**
   * base64url (no padding) ECDSA P-256 / SHA-256 signature over canonicalJson(payload):
   * r || s, 64 bytes, s in the low half (s <= n/2).
   */
  sig: string;
}

const SIG_BYTES = 64;
const PUBLIC_KEY_BYTES = 65;

/**
 * Server side: validates and signs a command payload. `secretKey` = 32-byte P-256 private scalar.
 * Signing is deterministic (RFC 6979, no extra entropy) and normalised to low-S.
 */
export function signCommand(payload: CommandPayload, secretKey: Uint8Array): CommandEnvelope {
  const valid = commandPayloadSchema.parse(payload);
  const sig = p256.sign(utf8Encode(canonicalJson(valid)), secretKey, {
    prehash: true,
    lowS: true,
    extraEntropy: false,
    format: "compact",
  });
  return { payload: valid, sig: base64urlEncode(sig) };
}

export interface CommandVerifyContext {
  /** Pinned server P-256 public key, uncompressed SEC1 (0x04 || X || Y, 65 bytes). */
  publicKey: Uint8Array;
  deviceId: string;
  /** Last accepted server counter for this device. */
  lastCtr: number;
  clockTrusted: boolean;
  /** Current unix seconds. */
  now: number;
}

export type CommandRejectReason =
  "FORMAT" | "BAD_SIGNATURE" | "SCHEMA" | "WRONG_DEVICE" | "REPLAY" | "EXPIRED";

export type CommandVerifyResult =
  { ok: true; payload: CommandPayload } | { ok: false; reason: CommandRejectReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict ECDSA P-256 / SHA-256 verification: r and s in [1, n-1], s <= n/2 (low-S, so each
 * message has one valid signature), uncompressed pinned key. Malformed input counts as invalid.
 */
function verifyStrict(sig: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (publicKey.length !== PUBLIC_KEY_BYTES || publicKey[0] !== 0x04) return false;
  try {
    return p256.verify(sig, message, publicKey, { prehash: true, lowS: true, format: "compact" });
  } catch {
    return false;
  }
}

function reject(reason: CommandRejectReason): CommandVerifyResult {
  return { ok: false, reason };
}

/**
 * Verifies a command envelope in the spec's device order:
 * signature -> device_id -> server counter -> expiry. Interlocks are the caller's job.
 *
 * Signature verification is strict ECDSA P-256 (low-S). A REPLAY result may still be a QoS1
 * redelivery: the device looks up `cmd_id` in its recent-results cache and resends that result.
 */
export function verifyCommand(envelope: unknown, ctx: CommandVerifyContext): CommandVerifyResult {
  let env = envelope;
  if (typeof env === "string") {
    try {
      env = JSON.parse(env) as unknown;
    } catch {
      return reject("FORMAT");
    }
  }
  if (!isRecord(env)) return reject("FORMAT");
  const keys = Object.keys(env).sort();
  if (keys.length !== 2 || keys[0] !== "payload" || keys[1] !== "sig") return reject("FORMAT");
  const { payload, sig } = env;
  if (!isRecord(payload) || typeof sig !== "string") return reject("FORMAT");

  let sigBytes: Uint8Array;
  let message: Uint8Array;
  try {
    sigBytes = base64urlDecode(sig);
    message = utf8Encode(canonicalJson(payload));
  } catch {
    return reject("FORMAT");
  }
  if (sigBytes.length !== SIG_BYTES) return reject("FORMAT");

  if (!verifyStrict(sigBytes, message, ctx.publicKey)) return reject("BAD_SIGNATURE");

  const parsed = commandPayloadSchema.safeParse(payload);
  if (!parsed.success) return reject("SCHEMA");
  const p = parsed.data;
  if (p.device_id !== ctx.deviceId) return reject("WRONG_DEVICE");
  if (p.ctr <= ctx.lastCtr) return reject("REPLAY");
  if (ctx.clockTrusted && ctx.now > p.expires_at) return reject("EXPIRED");
  return { ok: true, payload: p };
}
