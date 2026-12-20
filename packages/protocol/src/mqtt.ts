import { z } from "zod";
import { COMMAND_CODES } from "./commands.js";
import { openEnvelope, signCanonical } from "./envelope.js";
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

/**
 * Server side: validates and signs a command payload. `secretKey` = 32-byte P-256 private scalar.
 * Signing is deterministic (RFC 6979, no extra entropy) and normalised to low-S.
 */
export function signCommand(payload: CommandPayload, secretKey: Uint8Array): CommandEnvelope {
  const valid = commandPayloadSchema.parse(payload);
  return { payload: valid, sig: signCanonical(valid, secretKey) };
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
  const opened = openEnvelope(envelope, ctx.publicKey);
  if (!opened.ok) return reject(opened.reason);

  const parsed = commandPayloadSchema.safeParse(opened.payload);
  if (!parsed.success) return reject("SCHEMA");
  const p = parsed.data;
  if (p.device_id !== ctx.deviceId) return reject("WRONG_DEVICE");
  if (p.ctr <= ctx.lastCtr) return reject("REPLAY");
  if (ctx.clockTrusted && ctx.now > p.expires_at) return reject("EXPIRED");
  return { ok: true, payload: p };
}
