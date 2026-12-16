// Offline QR sharing of a diagnostic snapshot (engineer mode, P2-09).
//
// Text format: "obda1:" + base64url(UTF-8 JSON). The version lives in the prefix; a reader rejects
// versions it does not know. The JSON holds only what a repair shop needs to start: trouble codes,
// a few live values, the protocol and the time. The VIN is reduced to its last 6 characters
// (CLAUDE.md rule 6, SECURITY.md §6) — the schema cannot carry more. A time-limited share link
// through the backend (P2-07) replaces or complements this later.

import { base64urlDecode, base64urlEncode, utf8Decode, utf8Encode, type DtcKind } from "@obda/core";
import { z } from "zod";

export const SHARE_PREFIX = "obda1:";
/** Keeps the QR code at version ≤ 19 (error correction M), which phone cameras read easily. */
export const MAX_SHARE_CHARS = 600;
const MAX_DECODE_CHARS = MAX_SHARE_CHARS * 2;
const MAX_DTCS = 64;
const MAX_VALUES = 16;
const MAX_PROTOCOL = 64;

const KIND_CODE = { stored: "s", pending: "p", permanent: "q" } as const satisfies Record<DtcKind, string>;

const dtcCode = z.string().regex(/^[PCBU][0-9A-F]{4}$/);
const ecuId = z.string().regex(/^[0-9A-F]{2,8}$/);
const fieldKey = z.string().regex(/^[A-Za-z0-9_]{1,24}$/);

export const SharePayloadSchema = z.strictObject({
  /** Snapshot time, Unix seconds. */
  ts: z.number().int().nonnegative(),
  /** Last ≤ 6 VIN (or chassis number) characters. Never more. */
  vin6: z
    .string()
    .regex(/^[A-Z0-9-]{1,6}$/)
    .optional(),
  proto: z.string().min(1).max(MAX_PROTOCOL).optional(),
  /** [code, kind (s=stored, p=pending, q=permanent), ECU id]. */
  dtc: z.array(z.tuple([dtcCode, z.enum(["s", "p", "q"]), ecuId])).max(MAX_DTCS),
  /** [PID, field, value, unit]. */
  val: z
    .array(z.tuple([z.number().int().min(0).max(255), fieldKey, z.number(), z.string().max(16)]))
    .max(MAX_VALUES),
  /** Present when codes or values were left out to fit the size limit. */
  cut: z.literal(true).optional(),
});

export type SharePayload = z.infer<typeof SharePayloadSchema>;

export interface ShareInput {
  at: number;
  /** Full VIN from the garage; only its last 6 characters are used. */
  vin: string | null;
  protocol: string | null;
  dtcs: readonly { code: string; kind: DtcKind; ecu: string }[];
  values: readonly { pid: number; field: string; value: number; unit: string }[];
}

/** Last 6 characters of a VIN or JDM chassis number, upper case; null when there is none. */
export function vinTail(vin: string | null): string | null {
  const v = vin?.trim().toUpperCase() ?? "";
  return v ? v.slice(-6) : null;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Snapshot → payload. Drops anything the schema would reject instead of failing. */
export function buildSharePayload(input: ShareInput): SharePayload {
  const seen = new Set<string>();
  const dtc: SharePayload["dtc"] = [];
  for (const d of input.dtcs) {
    const entry: [string, "s" | "p" | "q", string] = [
      d.code.toUpperCase(),
      KIND_CODE[d.kind],
      d.ecu.toUpperCase(),
    ];
    const key = entry.join("|");
    if (seen.has(key) || !dtcCode.safeParse(entry[0]).success || !ecuId.safeParse(entry[2]).success) continue;
    seen.add(key);
    dtc.push(entry);
    if (dtc.length === MAX_DTCS) break;
  }
  const val: SharePayload["val"] = [];
  for (const v of input.values) {
    if (!Number.isFinite(v.value) || !Number.isInteger(v.pid) || v.pid < 0 || v.pid > 255) continue;
    if (!fieldKey.safeParse(v.field).success) continue;
    val.push([v.pid, v.field, round2(v.value), v.unit.slice(0, 16)]);
    if (val.length === MAX_VALUES) break;
  }
  const payload: SharePayload = { ts: Math.floor(input.at / 1000), dtc, val };
  const tail = vinTail(input.vin);
  if (tail && /^[A-Z0-9-]{1,6}$/.test(tail)) payload.vin6 = tail;
  const proto = input.protocol?.trim().slice(0, MAX_PROTOCOL);
  if (proto) payload.proto = proto;
  return payload;
}

function toText(payload: SharePayload): string {
  return SHARE_PREFIX + base64urlEncode(utf8Encode(JSON.stringify(payload)));
}

/**
 * Payload → QR text of at most `maxChars`. When it does not fit, live values are dropped first,
 * then trouble codes from the end, and `cut` is set. Throws RangeError if nothing fits.
 */
export function encodeSharePayload(payload: SharePayload, maxChars = MAX_SHARE_CHARS): string {
  const checked = SharePayloadSchema.parse(payload);
  let text = toText(checked);
  if (text.length <= maxChars) return text;
  const val = [...checked.val];
  const dtc = [...checked.dtc];
  for (;;) {
    if (val.length > 0) val.pop();
    else if (dtc.length > 0) dtc.pop();
    else break;
    text = toText({ ...checked, val, dtc, cut: true });
    if (text.length <= maxChars) return text;
  }
  throw new RangeError(`share payload does not fit in ${maxChars} characters`);
}

export type DecodeResult =
  | { ok: true; payload: SharePayload }
  | { ok: false; error: "not_obda" | "unsupported_version" | "too_large" | "invalid" };

/** Reads text scanned from a QR code. Never throws. */
export function decodeSharePayload(text: string): DecodeResult {
  const trimmed = text.trim();
  const version = /^obda(\d+):/.exec(trimmed);
  if (!version) return { ok: false, error: "not_obda" };
  if (!trimmed.startsWith(SHARE_PREFIX)) return { ok: false, error: "unsupported_version" };
  if (trimmed.length > MAX_DECODE_CHARS) return { ok: false, error: "too_large" };
  try {
    const json: unknown = JSON.parse(utf8Decode(base64urlDecode(trimmed.slice(SHARE_PREFIX.length))));
    const parsed = SharePayloadSchema.safeParse(json);
    return parsed.success ? { ok: true, payload: parsed.data } : { ok: false, error: "invalid" };
  } catch {
    return { ok: false, error: "invalid" };
  }
}

/** Masked VIN for display, e.g. "***********123456". */
export function maskedVinFromTail(vin6: string | undefined): string | null {
  return vin6 ? `${"*".repeat(11)}${vin6}` : null;
}
