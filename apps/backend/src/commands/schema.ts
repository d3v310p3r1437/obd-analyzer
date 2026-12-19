import { COMMAND_CODES, type CommandCode } from "@obda/protocol";
import { z } from "zod";
import type { CommandClass } from "../config.js";
import { type ServerKeys, keyedHash } from "../shared/crypto.js";
import { uuidSchema } from "../shared/schemas.js";
import type { CommandParams } from "../ports/commands.js";

/**
 * REST input of `POST /v1/devices/:deviceId/commands` (docs/specs/command-protocol.md, "Санал: REST API
 * (P4-01)"). The shape is checked here (400 invalid_request); the command itself and its parameters by
 * `parseCommand` (400 invalid_command).
 */
export const createCommandSchema = z.strictObject({
  command: z.string().min(1).max(32),
  params: z.record(z.string().max(64), z.unknown()).optional(),
  /** Set by the app only after biometric/PIN confirmation on the phone. Required for high-risk commands. */
  confirm: z.literal(true).optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, "16-64 of A-Z a-z 0-9 _ -"),
});
export type CreateCommandInput = z.output<typeof createCommandSchema>;

export const commandListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  /** `nextCursor` of the previous page. */
  cursor: z
    .string()
    .regex(/^\d{1,16}\.[0-9a-f-]{36}$/, "cursor")
    .optional(),
});
export type CommandListInput = z.output<typeof commandListQuerySchema>;

export const commandIdSchema = uuidSchema;

/**
 * Parameters per command. Everything else takes none. Keys and values become part of the signed payload
 * (snake_case, string/int/bool) and stay well inside the firmware limit of 8 parameters.
 */
const PARAM_SCHEMAS: Partial<Record<CommandCode, z.ZodType>> = {
  // SECURITY.md §2 note 4: the user confirmed the garage (exhaust) warning in the app. Required. The run
  // time is the device's (≤ 15 minutes, SECURITY.md §2); the firmware takes no duration parameter.
  ENGINE_START: z.strictObject({ garage_ack: z.literal(true) }),
};
const NO_PARAMS = z.strictObject({});

/** Commands that need `confirm: true` (biometric/PIN on the phone; SECURITY.md §3 and COMMAND-API). */
export const CONFIRM_REQUIRED: ReadonlySet<CommandCode> = new Set(["UNLOCK", "ENGINE_START", "ENGINE_STOP"]);

export const COMMAND_CLASS: Record<CommandCode, CommandClass> = {
  STATUS: "read",
  LOCATE: "read",
  LOCK: "body",
  UNLOCK: "body",
  MIRROR_FOLD: "body",
  MIRROR_UNFOLD: "body",
  ENGINE_START: "engine_start",
  ENGINE_STOP: "engine_stop",
};

export function isCommandCode(value: string): value is CommandCode {
  return (COMMAND_CODES as readonly string[]).includes(value);
}

/** The whitelisted command and its checked parameters, or null (→ 400 invalid_command). */
export function parseCommand(
  command: string,
  params: Record<string, unknown> | undefined,
): { command: CommandCode; params: CommandParams } | null {
  if (!isCommandCode(command)) return null;
  const schema = PARAM_SCHEMAS[command] ?? NO_PARAMS;
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success || typeof parsed.data !== "object" || parsed.data === null) return null;
  const out: CommandParams = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      out[key] = value;
  }
  return { command, params: out };
}

// --- device replies (v1/dev/{device_id}/ack and /result; "Санал: REST API (P4-01)") -------------------
// The format is the firmware pipeline's (firmware/components/cmd, obda_cmd_pipeline.h): canonical JSON,
// status words of the SMS reply (command-protocol §3), data in the SMS reply's charset.

const u32 = z.number().int().min(0).max(0xffffffff);
/** Upper-case reason code, e.g. an interlock reason (`SPEED_NOT_ZERO`) or a check (`EXPIRED`). */
export const reasonCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/);

/** `{"cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","v":1}`: the device verified the command and took it. */
export const commandAckSchema = z.strictObject({
  cmd_id: z.uuid(),
  ctr: u32,
  status: z.literal("RECEIVED"),
  v: z.literal(1),
});

/** Same statuses as the SMS reply (command-protocol §3). */
export const RESULT_STATUSES = ["OK", "DENIED", "PRECOND", "UNSUPPORTED", "BUSY", "ERROR"] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/**
 * `{"cmd":"LOCK","cmd_id":"<uuid>","ctr":N[,"data":"..."][,"reason":"CODE"][,"replay":true],"status":"OK","v":1}`.
 * `data` only with OK (STATUS/LOCATE), `reason` only otherwise; `replay` marks a result resent from the
 * device's cmd_id cache (then without data).
 */
export const commandResultSchema = z.strictObject({
  cmd: z.enum(COMMAND_CODES),
  cmd_id: z.uuid(),
  ctr: u32,
  data: z
    .string()
    .regex(/^[0-9A-Za-z.,:+_-]{1,40}$/)
    .optional(),
  reason: reasonCodeSchema.optional(),
  replay: z.boolean().optional(),
  status: z.enum(RESULT_STATUSES),
  v: z.literal(1),
});
export type CommandResultMessage = z.output<typeof commandResultSchema>;

/** Keys of result data that are a location: kept only with the binding's location consent (SECURITY.md §6). */
export const LOCATION_KEYS: readonly string[] = ["latE7", "lonE7"];

/** "12.6" → 12600 (decimal string × 10^scale, exact; no floating point). Null when out of shape. */
function scaledDecimal(text: string, scale: number): number | null {
  const m = /^(-?)(\d{1,3})(?:\.(\d{1,7}))?$/.exec(text);
  if (m === null) return null;
  const frac = (m[3] ?? "").padEnd(scale, "0");
  if (frac.length > scale) return null;
  const value = Number(m[2]) * 10 ** scale + Number(frac);
  return m[1] === "-" ? -value : value;
}

/**
 * Result data of a device (the SMS reply's `data`, command-protocol §3) as the API's flat object:
 * - STATUS `v12.6,L1,E0[,I1]` → `batteryMv`, `locked`, `engineRunning`, `ignition` (unknown items ignored);
 * - LOCATE `47.9184,106.9177` (degrees) → `latE7`, `lonE7`.
 * Anything else, or data that does not parse, gives null (the command still succeeded).
 */
export function parseResultData(command: CommandCode, data: string): Record<string, number | boolean> | null {
  if (command === "LOCATE") {
    const parts = data.split(",");
    if (parts.length !== 2) return null;
    const lat = scaledDecimal(parts[0] as string, 7);
    const lon = scaledDecimal(parts[1] as string, 7);
    if (lat === null || lon === null || Math.abs(lat) > 900_000_000 || Math.abs(lon) > 1_800_000_000)
      return null;
    return { latE7: lat, lonE7: lon };
  }
  if (command !== "STATUS") return null;
  const out: Record<string, number | boolean> = {};
  const flags: Record<string, string> = { L: "locked", E: "engineRunning", I: "ignition" };
  for (const item of data.split(",")) {
    const flag = /^([LEI])([01])$/.exec(item);
    if (flag !== null) {
      out[flags[flag[1] as string] as string] = flag[2] === "1";
      continue;
    }
    if (item.startsWith("v")) {
      const mv = scaledDecimal(item.slice(1), 3);
      if (mv !== null && mv >= 0 && mv <= 60_000) out.batteryMv = mv;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

// --- key ids ---------------------------------------------------------------------------------------------

const KID_ALPHABET = "0123456789abcdefghijklmnopqrstuv";

/**
 * The user's key id on the device (command-protocol §2: ≤ 8 of [0-9a-z], assigned by the server). Derived
 * from (device, user, key epoch) with a server key, so it is stable for one ownership period and changes
 * when the epoch is bumped on unbind/transfer (SECURITY.md §4). 8 base-32 digits = 40 bits of an HMAC.
 */
export function userKid(keys: ServerKeys, deviceId: string, userId: string, keyEpoch: number): string {
  const hex = keyedHash(keys.commandKid, "kid", deviceId, userId, String(keyEpoch));
  let value = BigInt(`0x${hex.slice(0, 10)}`);
  let kid = "";
  for (let i = 0; i < 8; i++) {
    kid = (KID_ALPHABET[Number(value & 31n)] as string) + kid;
    value >>= 5n;
  }
  return kid;
}
