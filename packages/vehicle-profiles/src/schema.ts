import { z } from "zod";
import { isSafeFormula } from "./formula.js";

// Vehicle profile schema v1 (docs/specs/vehicle-profile.md, PLAN §6.2).
// Trust rule: every node that carries numbers (CAN ids, requests, decode rules, action steps, wake
// frames) has `verified` + `evidence` (trace ids). `verified: false` data is read-only (CLAUDE.md rule 7).

export const MAX_CAN_ID_11 = 0x7ff;
export const MAX_CAN_ID_29 = 0x1fffffff;

/** Profile id and file name: lower-case slug, e.g. `toyota-prius-zvw30`. */
export const PROFILE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** ECU names, signal ids, feature keys: snake_case. */
export const NAME_RE = /^[a-z][a-z0-9_]*$/;
/** World Manufacturer Identifier: VIN characters (no I, O, Q). */
export const WMI_RE = /^[A-HJ-NPR-Z0-9]{3}$/;
/** Even-length hex without separators, e.g. `2181`. */
export const HEX_RE = /^(?:[0-9A-Fa-f]{2})+$/;
/** Trace id: path-like id under tools/simulator/traces/, e.g. `toyota/toyota-prius-zvw30/2026-10-01-hv`. */
export const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export const OBD_PROTOCOLS = [
  "ISO15765_11_500",
  "ISO15765_29_500",
  "ISO15765_11_250",
  "ISO15765_29_250",
  "ISO14230_FAST",
  "ISO14230_5BAUD",
  "ISO9141_2",
  "SAE_J1850_PWM",
  "SAE_J1850_VPW",
] as const;

/** Diagnostic protocol spoken by an ECU. `TOYOTA_21` = Toyota/KWP-style service 0x21 local ids. */
export const ECU_PROTOCOLS = ["OBD2", "UDS", "KWP2000", "TOYOTA_21"] as const;

export const DECODE_TYPES = ["u8", "u16be", "s16be", "u32be", "bits", "array_u16be", "formula"] as const;

/** Body commands a profile may define (docs/specs/command-protocol.md §1, profile-backed rows). */
export const ACTION_NAMES = [
  "LOCK",
  "UNLOCK",
  "MIRROR_FOLD",
  "MIRROR_UNFOLD",
  "ENGINE_START",
  "ENGINE_STOP",
] as const;

/** Interlock conditions (docs/SECURITY.md §2). The firmware checks them; profiles declare them. */
export const PRECONDITIONS = [
  "speed_zero",
  "engine_off_or_ignition_off",
  "gear_park",
  "doors_closed",
  "hood_closed",
  "battery_ok",
  "garage_warning_ack",
  "remote_started",
] as const;

export const WAKE_METHODS = ["none", "can_frame"] as const;

const VERIFIED_NEEDS_EVIDENCE = "verified: true needs at least one trace id in evidence";

/** CAN identifier: 11-bit (≤ 0x7FF) or 29-bit (≤ 0x1FFFFFFF). */
export const canIdSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_CAN_ID_29, { message: "CAN id must be 11-bit (≤ 0x7FF) or 29-bit (≤ 0x1FFFFFFF)" });

const hex = (maxBytes: number) =>
  z
    .string()
    .regex(HEX_RE, { message: "must be even-length hex without separators" })
    .max(maxBytes * 2, { message: `at most ${maxBytes} bytes` });

const evidence = z.array(z.string().regex(TRACE_ID_RE, { message: "invalid trace id" }));
const trust = { verified: z.boolean(), evidence };

const byteOffset = z.number().int().min(0).max(4094);
const unit = z.string().trim().min(1).max(16);
const linear = {
  /** Byte offset in the full positive response (response SID included). */
  offset: byteOffset,
  /** value = raw * scale + bias. */
  scale: z.number().optional(),
  bias: z.number().optional(),
  unit: unit.optional(),
};

export const signalDecodeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("u8"), ...linear }),
  z.strictObject({ type: z.literal("u16be"), ...linear }),
  z.strictObject({ type: z.literal("s16be"), ...linear }),
  z.strictObject({ type: z.literal("u32be"), ...linear }),
  z.strictObject({
    type: z.literal("bits"),
    offset: byteOffset,
    /** Lowest bit of the field, 0 = LSB. */
    bit: z.number().int().min(0).max(7),
    /** Field width in bits (default 1); bit + length ≤ 8. */
    length: z.number().int().min(1).max(8).optional(),
    unit: unit.optional(),
  }),
  z.strictObject({ type: z.literal("array_u16be"), ...linear, count: z.number().int().min(1).max(255) }),
  z.strictObject({
    type: z.literal("formula"),
    /** A = payload[offset], B = payload[offset + 1], … */
    offset: byteOffset,
    expr: z
      .string()
      .refine(isSafeFormula, { message: "formula may only use A-D, numbers, + - * / and parentheses" }),
    unit: unit.optional(),
  }),
]);

export const ecuSchema = z
  .strictObject({
    name: z.string().regex(NAME_RE),
    tx: canIdSchema,
    rx: canIdSchema,
    protocol: z.enum(ECU_PROTOCOLS),
    ...trust,
  })
  .refine((e) => !e.verified || e.evidence.length > 0, {
    message: VERIFIED_NEEDS_EVIDENCE,
    path: ["evidence"],
  });

export const signalSchema = z
  .strictObject({
    id: z.string().regex(NAME_RE),
    /** ECU `name` from the same profile. */
    ecu: z.string().regex(NAME_RE),
    request: hex(64),
    decode: signalDecodeSchema,
    ...trust,
  })
  .refine((s) => !s.verified || s.evidence.length > 0, {
    message: VERIFIED_NEEDS_EVIDENCE,
    path: ["evidence"],
  })
  .refine((s) => s.decode.type !== "bits" || s.decode.bit + (s.decode.length ?? 1) <= 8, {
    message: "bits field must fit in one byte (bit + length ≤ 8)",
    path: ["decode"],
  });

export const actionStepSchema = z
  .strictObject({
    /** ECU `name` from the same profile. */
    ecu: z.string().regex(NAME_RE),
    request: hex(64),
    /** Expected start of the positive response (hex). */
    expect: hex(64).optional(),
    /** Pause after this step. */
    delay_ms: z.number().int().min(0).max(10_000).optional(),
    ...trust,
  })
  .refine((s) => !s.verified || s.evidence.length > 0, {
    message: VERIFIED_NEEDS_EVIDENCE,
    path: ["evidence"],
  });

export const actionWakeSchema = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("none") }),
  z.strictObject({
    method: z.literal("can_frame"),
    id: canIdSchema,
    /** Classic CAN payload, 1–8 bytes. */
    data: hex(8),
    ...trust,
  }),
]);

export const actionSchema = z
  .strictObject({
    wake: actionWakeSchema,
    preconditions: z.array(z.enum(PRECONDITIONS)),
    steps: z.array(actionStepSchema),
    verified: z.boolean(),
  })
  .refine((a) => !a.verified || a.steps.length > 0, {
    message: "verified action needs at least one step",
    path: ["steps"],
  })
  .refine((a) => !a.verified || a.steps.every((s) => s.verified), {
    message: "verified action needs every step verified",
    path: ["steps"],
  })
  .refine((a) => a.wake.method === "none" || !a.wake.verified || a.wake.evidence.length > 0, {
    message: VERIFIED_NEEDS_EVIDENCE,
    path: ["wake", "evidence"],
  })
  .refine((a) => !a.verified || a.wake.method === "none" || a.wake.verified, {
    message: "verified action needs a verified wake frame",
    path: ["wake"],
  });

const year = z.number().int().min(1970).max(2100);

export const vehicleProfileSchema = z.strictObject({
  id: z.string().regex(PROFILE_ID_RE),
  make: z.string().trim().min(1),
  models: z.array(z.string().trim().min(1)).min(1),
  /** [first, last] model year, inclusive. */
  years: z.tuple([year, year]).refine(([from, to]) => from <= to, { message: "years must be [from, to]" }),
  markets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).min(1),
  match: z.strictObject({
    vin_wmi: z.array(z.string().regex(WMI_RE, { message: "WMI is 3 VIN characters (no I, O, Q)" })),
    calid_prefix: z.array(z.string().regex(/^[\x21-\x7E]{1,16}$/, { message: "1-16 printable ASCII" })),
  }),
  bus: z.strictObject({
    obd_protocol: z.enum(OBD_PROTOCOLS),
    can_fd: z.boolean(),
    secure_gateway: z.boolean(),
  }),
  ecus: z.array(ecuSchema).min(1),
  signals: z.array(signalSchema).default([]),
  /** Keyed by command name (ACTION_NAMES). */
  actions: z.record(z.string(), actionSchema).default({}),
  features: z.record(z.string().regex(NAME_RE), z.boolean()).default({}),
});

export type VehicleProfile = z.infer<typeof vehicleProfileSchema>;
export type VehicleProfileInput = z.input<typeof vehicleProfileSchema>;
export type Ecu = z.infer<typeof ecuSchema>;
export type Signal = z.infer<typeof signalSchema>;
export type SignalDecode = z.infer<typeof signalDecodeSchema>;
export type DecodeType = (typeof DECODE_TYPES)[number];
export type Action = z.infer<typeof actionSchema>;
export type ActionStep = z.infer<typeof actionStepSchema>;
export type ActionWake = z.infer<typeof actionWakeSchema>;
export type ActionName = (typeof ACTION_NAMES)[number];
export type Precondition = (typeof PRECONDITIONS)[number];
export type EcuProtocol = (typeof ECU_PROTOCOLS)[number];
export type ObdProtocol = (typeof OBD_PROTOCOLS)[number];

/** 11 for ids ≤ 0x7FF, otherwise 29. */
export function canIdBits(id: number): 11 | 29 {
  return id <= MAX_CAN_ID_11 ? 11 : 29;
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// Compile-time guard: DECODE_TYPES and the decode union stay in sync.
const _decodeTypesInSync: Same<SignalDecode["type"], DecodeType> = true;
