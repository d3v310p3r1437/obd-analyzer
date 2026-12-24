import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlDecode, base64urlEncode, constantTimeEqual, utf8Encode } from "@obda/core";
import { SMS_CODES, isSmsCode, type SmsCode } from "./commands.js";
import { assertId, assertKey, assertKid, assertU32, isKid, parseU32 } from "./validate.js";

// docs/specs/command-protocol.md §3

export const SMS_VERSION = 1;
export const SMS_MAX_LENGTH = 160;
export const MAC_BYTES = 16;
const MAC_CHARS = 22;
export const TS_WINDOW_S = 300;

const REQUEST_DOMAIN = "OBDA-SMS";
const REPLY_DOMAIN = "OBDA-SMS-R";

export const SMS_REPLY_STATUSES = ["OK", "DENIED", "PRECOND", "UNSUPPORTED", "BUSY", "ERROR"] as const;
export type SmsReplyStatus = (typeof SMS_REPLY_STATUSES)[number];

/** Reply data: GSM-7-safe, no whitespace. May contain '.', e.g. "47.9184,106.9177". */
const REPLY_DATA_RE = /^[0-9A-Za-z.,:+_-]+$/;

function tag(domain: string, key: Uint8Array, deviceId: string, body: string): Uint8Array {
  return hmac(sha256, key, utf8Encode(`${domain}|${deviceId}|${body}`)).slice(0, MAC_BYTES);
}

function decodeMac(text: string): Uint8Array | undefined {
  if (text.length !== MAC_CHARS) return undefined;
  try {
    return base64urlDecode(text);
  } catch {
    return undefined;
  }
}

// --- requests ----------------------------------------------------------------------------------

/**
 * High-risk commands (UNLOCK, ENGINE_START): their SMS must carry a real `ts` (spec §10.6). The device
 * answers `ts = 0` with EXPIRED and runs them only with a trusted clock.
 */
export const HIGH_RISK_SMS_CODES: readonly SmsCode[] = ["UNL", "EST"];

export function isHighRiskSmsCode(cmd: SmsCode): boolean {
  return HIGH_RISK_SMS_CODES.includes(cmd);
}

export interface SmsFields {
  cmd: SmsCode;
  kid: string;
  ctr: number;
  /** Unix seconds from the app clock; 0 = unknown (not allowed for UNL / EST). */
  ts: number;
}

export interface ParsedSms extends SmsFields {
  ver: 1;
  /** `<ver>.<cmd>.<kid>.<ctr>.<ts>` — the MAC input body. */
  body: string;
  mac: string;
}

export function encodeSms(key: Uint8Array, deviceId: string, fields: SmsFields): string {
  assertKey(key);
  assertId("deviceId", deviceId);
  if (!isSmsCode(fields.cmd)) throw new RangeError(`cmd must be one of ${SMS_CODES.join(",")}`);
  assertKid(fields.kid);
  assertU32("ctr", fields.ctr);
  assertU32("ts", fields.ts);
  if (fields.ts === 0 && isHighRiskSmsCode(fields.cmd)) {
    throw new RangeError(`ts must be a real time for ${fields.cmd} (spec §10.6)`);
  }
  const body = `${SMS_VERSION}.${fields.cmd}.${fields.kid}.${fields.ctr}.${fields.ts}`;
  return `${body}.${base64urlEncode(tag(REQUEST_DOMAIN, key, deviceId, body))}`;
}

/** Strict format parse only (no MAC check). Returns null for anything malformed. */
export function parseSms(text: string): ParsedSms | null {
  if (text.length === 0 || text.length > SMS_MAX_LENGTH) return null;
  const parts = text.split(".");
  if (parts.length !== 6) return null;
  const [ver, cmd, kid, ctrText, tsText, mac] = parts as [string, string, string, string, string, string];
  if (ver !== String(SMS_VERSION) || !isSmsCode(cmd) || !isKid(kid)) return null;
  const ctr = parseU32(ctrText);
  const ts = parseU32(tsText);
  if (ctr === undefined || ts === undefined || decodeMac(mac) === undefined) return null;
  return { ver: 1, cmd, kid, ctr, ts, body: parts.slice(0, 5).join("."), mac };
}

export interface KidRecord {
  key: Uint8Array;
  lastCtr: number;
  revoked: boolean;
}

export interface SmsVerifyContext {
  deviceId: string;
  lookupKid(kid: string): KidRecord | undefined;
  /** True only when the clock is synced (GNSS/NITZ/server). */
  clockTrusted: boolean;
  /** Current unix seconds. */
  now: number;
}

export type SmsRejectReason = "FORMAT" | "UNKNOWN_KID" | "REVOKED" | "BAD_MAC" | "REPLAY" | "EXPIRED";

export type SmsVerifyResult = { ok: true; sms: ParsedSms } | { ok: false; reason: SmsRejectReason };

/**
 * Verifies an incoming command SMS in the spec's device order:
 * format -> kid registered/not revoked -> MAC (constant time) -> ctr > lastCtr -> time (UNL / EST
 * need ts != 0; the ±300 s window with a trusted clock and a known ts).
 *
 * Pure: on success the CALLER must persist `lastCtr = sms.ctr` (NVS commit) BEFORE executing,
 * then check role and interlocks. Devices drop FORMAT failures silently (no reply).
 */
export function verifySms(text: string, ctx: SmsVerifyContext): SmsVerifyResult {
  const sms = parseSms(text);
  if (!sms) return { ok: false, reason: "FORMAT" };
  const rec = ctx.lookupKid(sms.kid);
  if (!rec) return { ok: false, reason: "UNKNOWN_KID" };
  if (rec.revoked) return { ok: false, reason: "REVOKED" };
  const expected = tag(REQUEST_DOMAIN, rec.key, ctx.deviceId, sms.body);
  if (!constantTimeEqual(expected, decodeMac(sms.mac) as Uint8Array)) return { ok: false, reason: "BAD_MAC" };
  if (sms.ctr <= rec.lastCtr) return { ok: false, reason: "REPLAY" };
  if (sms.ts === 0 && isHighRiskSmsCode(sms.cmd)) return { ok: false, reason: "EXPIRED" };
  if (ctx.clockTrusted && sms.ts !== 0 && Math.abs(ctx.now - sms.ts) > TS_WINDOW_S) {
    return { ok: false, reason: "EXPIRED" };
  }
  return { ok: true, sms };
}

// --- replies -----------------------------------------------------------------------------------

export interface SmsReplyFields {
  cmd: SmsCode;
  ctr: number;
  status: SmsReplyStatus;
  /** Defaults to "-" (empty). */
  data?: string;
}

export interface ParsedSmsReply {
  cmd: SmsCode;
  ctr: number;
  status: SmsReplyStatus;
  data: string;
}

function isStatus(value: string): value is SmsReplyStatus {
  return (SMS_REPLY_STATUSES as readonly string[]).includes(value);
}

export function encodeSmsReply(key: Uint8Array, deviceId: string, fields: SmsReplyFields): string {
  assertKey(key);
  assertId("deviceId", deviceId);
  if (!isSmsCode(fields.cmd)) throw new RangeError("invalid cmd");
  assertU32("ctr", fields.ctr);
  if (!isStatus(fields.status)) throw new RangeError("invalid status");
  const data = fields.data ?? "-";
  if (!REPLY_DATA_RE.test(data)) throw new RangeError(`data must match ${REPLY_DATA_RE}`);
  const body = `${SMS_VERSION}.R.${fields.cmd}.${fields.ctr}.${fields.status}.${data}`;
  const text = `${body}.${base64urlEncode(tag(REPLY_DOMAIN, key, deviceId, body))}`;
  if (text.length > SMS_MAX_LENGTH) throw new RangeError("reply longer than one SMS");
  return text;
}

/** `1.R.<cmd>.<ctr>.<status>.<data>.<mac>`; `data` may itself contain '.'. */
export function parseSmsReply(text: string): (ParsedSmsReply & { body: string; mac: string }) | null {
  if (text.length === 0 || text.length > SMS_MAX_LENGTH) return null;
  const parts = text.split(".");
  if (parts.length < 7) return null;
  const [ver, r, cmd, ctrText, status] = parts as [string, string, string, string, string];
  const mac = parts[parts.length - 1] as string;
  const data = parts.slice(5, -1).join(".");
  if (ver !== String(SMS_VERSION) || r !== "R" || !isSmsCode(cmd) || !isStatus(status)) return null;
  const ctr = parseU32(ctrText);
  if (ctr === undefined || !REPLY_DATA_RE.test(data) || decodeMac(mac) === undefined) return null;
  return { cmd, ctr, status, data, body: parts.slice(0, -1).join("."), mac };
}

export type SmsReplyVerifyResult =
  { ok: true; reply: ParsedSmsReply } | { ok: false; reason: "FORMAT" | "BAD_MAC" };

/** App-side verification of a device reply. Match `ctr` against the pending request yourself. */
export function verifySmsReply(text: string, key: Uint8Array, deviceId: string): SmsReplyVerifyResult {
  const parsed = parseSmsReply(text);
  if (!parsed) return { ok: false, reason: "FORMAT" };
  const expected = tag(REPLY_DOMAIN, key, deviceId, parsed.body);
  if (!constantTimeEqual(expected, decodeMac(parsed.mac) as Uint8Array))
    return { ok: false, reason: "BAD_MAC" };
  const { cmd, ctr, status, data } = parsed;
  return { ok: true, reply: { cmd, ctr, status, data } };
}
