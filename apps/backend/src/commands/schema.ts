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

// --- device replies (v1/dev/{device_id}/ack and /result; command-protocol §8) --------------------------
// The firmware pipeline's format (firmware/components/cmd, obda_cmd_pipeline.h): canonical JSON, the signed
// command's `cmd` and `ctr`, status words of the SMS reply (command-protocol §3), data as an object of
// integers and booleans. Golden bytes shared with the firmware test: docs/specs/test-vectors/command-reply-v1.json.

const u32 = z.number().int().min(0).max(0xffffffff);
/** Upper-case reason code, e.g. an interlock reason (`SPEED_NOT_ZERO`) or a check (`EXPIRED`). */
export const reasonCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/);
/**
 * The device's unix time when it replied, 0 when its clock is not trusted. Informational only: never used to
 * order or accept anything (the device clock may be wrong).
 */
const deviceTsSchema = u32;

/**
 * `{"cmd":"LOCK","cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","ts":N,"v":1}`: the device verified the command
 * and took it. `cmd` and `ctr` must be the signed command's.
 */
export const commandAckSchema = z.strictObject({
  cmd: z.enum(COMMAND_CODES),
  cmd_id: z.uuid(),
  ctr: u32,
  status: z.literal("RECEIVED"),
  ts: deviceTsSchema.optional(),
  v: z.literal(1),
});

/** Same statuses as the SMS reply (command-protocol §3). */
export const RESULT_STATUSES = ["OK", "DENIED", "PRECOND", "UNSUPPORTED", "BUSY", "ERROR"] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];

/** The firmware's limits for result data (OBDA_PIPE_FIELDS_MAX, OBDA_PIPE_FIELD_KEY_MAX). */
export const RESULT_DATA_MAX_KEYS = 8;
const SAFE_INT = 2 ** 53 - 1;

/** `{"vbat_mv":12600,"locked":true}`: 1..8 keys of `[a-z0-9_]{1,32}`, each an integer (±(2^53 − 1)) or boolean. */
export const resultDataSchema = z
  .record(
    z.string().regex(/^[a-z0-9_]{1,32}$/),
    z.union([z.number().int().min(-SAFE_INT).max(SAFE_INT), z.boolean()]),
  )
  .refine((d) => {
    const n = Object.keys(d).length;
    return n >= 1 && n <= RESULT_DATA_MAX_KEYS;
  }, "1-8 keys");
export type ResultData = z.output<typeof resultDataSchema>;

/**
 * `{"cmd":"LOCK","cmd_id":"<uuid>","ctr":N[,"data":{...}][,"reason":"CODE"][,"replay":true],"status":"OK","ts":N,"v":1}`.
 * `data` only with OK (STATUS/LOCATE), `reason` only otherwise; `replay` marks a result resent from the
 * device's cmd_id cache (then without data). `cmd` and `ctr` must be the signed command's.
 */
export const commandResultSchema = z.strictObject({
  cmd: z.enum(COMMAND_CODES),
  cmd_id: z.uuid(),
  ctr: u32,
  data: resultDataSchema.optional(),
  reason: reasonCodeSchema.optional(),
  replay: z.boolean().optional(),
  status: z.enum(RESULT_STATUSES),
  ts: deviceTsSchema.optional(),
  v: z.literal(1),
});
export type CommandResultMessage = z.output<typeof commandResultSchema>;

/** Keys of result data that are a location: kept only with the binding's location consent (SECURITY.md §6). */
export const LOCATION_KEYS: readonly string[] = ["latE7", "lonE7"];

type DataField = { key: string; kind: "int"; min: number; max: number } | { key: string; kind: "bool" };

/** Device data keys → API keys, per command. Anything else (or of the wrong type or range) is dropped. */
const RESULT_FIELDS: Partial<Record<CommandCode, ReadonlyMap<string, DataField>>> = {
  STATUS: new Map<string, DataField>([
    ["vbat_mv", { key: "batteryMv", kind: "int", min: 0, max: 60_000 }],
    ["locked", { key: "locked", kind: "bool" }],
    ["engine", { key: "engineRunning", kind: "bool" }],
    ["ignition", { key: "ignition", kind: "bool" }],
  ]),
  LOCATE: new Map<string, DataField>([
    ["lat_e7", { key: "latE7", kind: "int", min: -900_000_000, max: 900_000_000 }],
    ["lon_e7", { key: "lonE7", kind: "int", min: -1_800_000_000, max: 1_800_000_000 }],
  ]),
};

/**
 * Result data of a device as the API's flat object:
 * - STATUS `vbat_mv`, `locked`, `engine`, `ignition` → `batteryMv`, `locked`, `engineRunning`, `ignition`;
 * - LOCATE `lat_e7`, `lon_e7` (degrees × 10^7) → `latE7`, `lonE7`, only both together.
 * Unknown keys, values of the wrong type or out of range are dropped; null when nothing is left (the command
 * still succeeded). Location consent is applied by the caller.
 */
export function parseResultData(
  command: CommandCode,
  data: ResultData,
): Record<string, number | boolean> | null {
  const fields = RESULT_FIELDS[command];
  if (fields === undefined) return null;
  const out: Record<string, number | boolean> = {};
  for (const [deviceKey, value] of Object.entries(data)) {
    const field = fields.get(deviceKey);
    if (field === undefined) continue;
    if (field.kind === "bool") {
      if (typeof value === "boolean") out[field.key] = value;
    } else if (typeof value === "number" && value >= field.min && value <= field.max) {
      out[field.key] = value;
    }
  }
  if (command === "LOCATE" && !("latE7" in out && "lonE7" in out)) return null;
  return Object.keys(out).length > 0 ? out : null;
}

// --- key ids ---------------------------------------------------------------------------------------------

const KID_ALPHABET = "0123456789abcdefghijklmnopqrstuv";

/**
 * The user's key id on the device (command-protocol §2: ≤ 8 of [0-9a-z], assigned by the server). Derived
 * from (device, user, key epoch, key generation) with a server key, so it is stable for one ownership period
 * and changes when the epoch is bumped on unbind/transfer (SECURITY.md §4) or the user's generation is bumped
 * because a phone was lost. Generation 0 hashes exactly what it did before generations existed, so kids
 * already on devices stay the same. 8 base-32 digits = 40 bits of an HMAC.
 */
export function userKid(
  keys: ServerKeys,
  deviceId: string,
  userId: string,
  keyEpoch: number,
  gen = 0,
): string {
  const parts = [deviceId, userId, String(keyEpoch), ...(gen === 0 ? [] : [String(gen)])];
  const hex = keyedHash(keys.commandKid, "kid", ...parts);
  let value = BigInt(`0x${hex.slice(0, 10)}`);
  let kid = "";
  for (let i = 0; i < 8; i++) {
    kid = (KID_ALPHABET[Number(value & 31n)] as string) + kid;
    value >>= 5n;
  }
  return kid;
}
