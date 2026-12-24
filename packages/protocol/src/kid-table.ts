import { z } from "zod";
import { openEnvelope, signCanonical } from "./envelope.js";
import { U32_MAX } from "./validate.js";

// docs/specs/command-protocol.md §9 (proposal): kid table sync on v1/dev/{device_id}/admin. The same envelope,
// canonical JSON, server key and strict signature check as the commands (§4); the payload schema below is
// disjoint from the command schema (`type`/`kids`/`table_ver` versus `cmd`), so a validly signed message of one
// kind is SCHEMA as the other.

const u32 = z.number().int().min(0).max(U32_MAX);

/** Firmware OBDA_PIPE_MAX_KIDS. */
export const KID_TABLE_MAX_ENTRIES = 8;
/** Firmware OBDA_MQTT_MAX_LEN and the modem's OBDA_MODEM_PAYLOAD_MAX: the whole envelope as sent. */
export const KID_TABLE_MAX_ENVELOPE_BYTES = 1024;

/** viewer: STATUS, LOCATE. driver: + LOCK, UNLOCK, MIRROR_*. owner: + ENGINE_START, ENGINE_STOP. */
export const KID_ROLES = ["viewer", "driver", "owner"] as const;
export type KidRole = (typeof KID_ROLES)[number];

/** Optional u32 fields are absent when 0, so 0 has one encoding only (never written as 0). */
const positiveU32 = u32.min(1);

export const kidTableEntrySchema = z.strictObject({
  /**
   * Highest SMS counter the server knows was used or issued for this kid (§9.2): the device keeps
   * last_ctr = max(its own, ctr_floor), so a table re-sent after its counters were lost (NVS erased) does
   * not make old SMS valid again. Absent = 0 (no floor); the server leaves it out on revoked entries.
   */
  ctr_floor: positiveU32.optional(),
  epoch: u32,
  /** Key generation of this user (§2): bumped when the phone is lost. Absent = 0. Part of the kid's identity. */
  gen: positiveU32.optional(),
  kid: z.string().regex(/^[0-9a-z]{1,8}$/),
  revoked: z.boolean(),
  role: z.enum(KID_ROLES),
  /** Where the device sends SMS replies for this kid (E.164). Absent: no SMS reply. */
  sms_to: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .optional(),
  user_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
export type KidTableEntry = z.infer<typeof kidTableEntrySchema>;

export const kidTablePayloadSchema = z
  .strictObject({
    device_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    expires_at: u32,
    issued_at: u32,
    kids: z
      .array(kidTableEntrySchema)
      .max(KID_TABLE_MAX_ENTRIES)
      .refine((kids) => new Set(kids.map((k) => k.kid)).size === kids.length, { message: "duplicate kid" }),
    /**
     * Highest MQTT command counter the server has issued for this device (§9.2): the device keeps
     * mqtt_last_ctr = max(its own, mqtt_ctr_floor). Absent = 0.
     */
    mqtt_ctr_floor: positiveU32.optional(),
    table_ver: u32.min(1),
    type: z.literal("kid_table"),
    v: z.literal(1),
  })
  .refine((p) => p.expires_at >= p.issued_at, { message: "expires_at before issued_at" });
export type KidTablePayload = z.infer<typeof kidTablePayloadSchema>;

export interface KidTableEnvelope {
  payload: KidTablePayload;
  /** Same as CommandEnvelope.sig: base64url r || s (64 bytes, low-S) over canonicalJson(payload). */
  sig: string;
}

/** Server side: validates and signs a kid table (deterministic, RFC 6979, low-S). */
export function signKidTable(payload: KidTablePayload, secretKey: Uint8Array): KidTableEnvelope {
  const valid = kidTablePayloadSchema.parse(payload);
  return { payload: valid, sig: signCanonical(valid, secretKey) };
}

export interface KidTableVerifyContext {
  /** Pinned server P-256 public key, uncompressed SEC1 (65 bytes). */
  publicKey: Uint8Array;
  deviceId: string;
  /** Version of the table the device holds now (0 = none yet). */
  currentVer: number;
  clockTrusted: boolean;
  /** Current unix seconds. */
  now: number;
}

export type KidTableRejectReason =
  "FORMAT" | "BAD_SIGNATURE" | "SCHEMA" | "WRONG_DEVICE" | "STALE" | "CURRENT" | "EXPIRED";

export type KidTableVerifyResult =
  { ok: true; payload: KidTablePayload } | { ok: false; reason: KidTableRejectReason };

/**
 * The device's check order (§9.3): format -> signature -> schema -> device_id -> version (STALE older,
 * CURRENT equal) -> expiry. Applying the table (UNREVOKE, KID_CHANGED, storage) is the device's job.
 */
export function verifyKidTable(envelope: unknown, ctx: KidTableVerifyContext): KidTableVerifyResult {
  const opened = openEnvelope(envelope, ctx.publicKey);
  if (!opened.ok) return { ok: false, reason: opened.reason };
  const parsed = kidTablePayloadSchema.safeParse(opened.payload);
  if (!parsed.success) return { ok: false, reason: "SCHEMA" };
  const p = parsed.data;
  if (p.device_id !== ctx.deviceId) return { ok: false, reason: "WRONG_DEVICE" };
  if (p.table_ver < ctx.currentVer) return { ok: false, reason: "STALE" };
  if (p.table_ver === ctx.currentVer) return { ok: false, reason: "CURRENT" };
  if (ctx.clockTrusted && ctx.now > p.expires_at) return { ok: false, reason: "EXPIRED" };
  return { ok: true, payload: p };
}

/** Ack statuses (§9.4). */
export const KID_TABLE_ACK_STATUSES = ["APPLIED", "CURRENT", "STALE", "REJECTED"] as const;
export type KidTableAckStatus = (typeof KID_TABLE_ACK_STATUSES)[number];

/** Reasons of a REJECTED ack. */
export const KID_TABLE_REJECT_REASONS = [
  "WRONG_DEVICE",
  "EXPIRED",
  "UNREVOKE",
  "KID_CHANGED",
  "STORAGE",
] as const;

/**
 * Device -> server on v1/dev/{device_id}/admin_ack:
 * `{"cur_ver":N[,"reason":"CODE"],"status":"APPLIED","table_ver":N,"ts":N,"type":"kid_table","v":1}`.
 * `reason` only with REJECTED. `ts` is the device's unix time (0 = clock not trusted), informational only.
 */
export const kidTableAckSchema = z
  .strictObject({
    cur_ver: u32,
    reason: z.enum(KID_TABLE_REJECT_REASONS).optional(),
    status: z.enum(KID_TABLE_ACK_STATUSES),
    table_ver: u32,
    ts: u32,
    type: z.literal("kid_table"),
    v: z.literal(1),
  })
  .refine((a) => (a.status === "REJECTED") === (a.reason !== undefined), {
    message: "reason exactly with REJECTED",
  });
export type KidTableAck = z.infer<typeof kidTableAckSchema>;
