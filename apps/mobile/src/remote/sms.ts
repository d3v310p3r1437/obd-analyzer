// SMS fallback: the phone builds the signed command SMS itself (docs/specs/command-protocol.md §3) with
// @obda/protocol and the user sends it from the system SMS composer. No crypto is written here: the MAC
// comes from encodeSms / verifySmsReply (CLAUDE.md rule 5).
// SECURITY-REVIEW: K_user handling, counter reservation (a counter is never used twice), step-up gate.
// Never log the key, the SMS text or the device phone number.

import { base64urlDecode, base64urlEncode } from "@obda/core";
import {
  type SmsReplyStatus,
  commandToSmsCode,
  encodeSms,
  isHighRiskSmsCode,
  smsCodeToCommand,
  verifySmsReply,
} from "@obda/protocol";
import { z } from "zod";
import type { CommandCode } from "./commands";
import { type StepUpProof, consumeStepUp, smsPurpose } from "./step-up";

/**
 * Commands offered over SMS. ENGINE_START is left out: the SMS format has no garage acknowledgement
 * field, so the firmware answers every SMS start with PRECOND (SECURITY.md §2 proposal 4); sending it
 * would only burn a counter.
 */
export const SMS_COMMANDS: readonly CommandCode[] = [
  "STATUS",
  "LOCATE",
  "LOCK",
  "UNLOCK",
  "MIRROR_FOLD",
  "MIRROR_UNFOLD",
  "ENGINE_STOP",
];

export function smsAllowed(command: CommandCode): boolean {
  return SMS_COMMANDS.includes(command);
}

export const U32_MAX = 0xffff_ffff;

// --- K_user -------------------------------------------------------------------------------------------

/** The per-user SMS key of one device (K_user, 32 bytes) and its key id. */
export interface SmsCredential {
  kid: string;
  key: Uint8Array;
}

/**
 * Stored form: `{"v":1,"kid":"7f3a1","key":"<43 base64url>"}`. How it gets onto the phone (K_user
 * provisioning) is not defined yet: docs/OWNER-ACTIONS.md, P4-05.
 */
const credentialRecordSchema = z.object({
  v: z.literal(1),
  kid: z.string().regex(/^[0-9a-z]{1,8}$/),
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export function parseSmsCredential(raw: string | null): SmsCredential | null {
  if (raw === null || raw.length > 256) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = credentialRecordSchema.safeParse(json);
  if (!parsed.success) return null;
  let key: Uint8Array;
  try {
    key = base64urlDecode(parsed.data.key);
  } catch {
    return null;
  }
  return key.length === 32 ? { kid: parsed.data.kid, key } : null;
}

export function serializeSmsCredential(credential: SmsCredential): string {
  if (!/^[0-9a-z]{1,8}$/.test(credential.kid) || credential.key.length !== 32) {
    throw new RangeError("invalid SMS credential");
  }
  return JSON.stringify({ v: 1, kid: credential.kid, key: base64urlEncode(credential.key) });
}

// --- stores (platform implementations in sms-stores.ts) -----------------------------------------------

export interface SmsKeyStore {
  /** null = no key for this device (SMS fallback "not set up"). */
  load(deviceId: string): Promise<SmsCredential | null>;
  save(deviceId: string, credential: SmsCredential): Promise<void>;
  clear(deviceId: string): Promise<void>;
}

/** The last counter used per (device, kid). Must survive app restarts; never goes back. */
export interface SmsCounterStore {
  load(deviceId: string, kid: string): Promise<number | null>;
  save(deviceId: string, kid: string, ctr: number): Promise<void>;
}

/** The device SIM's phone number (E.164), entered by the user. Personal data: never logged. */
export interface DevicePhoneStore {
  load(deviceId: string): Promise<string | null>;
  save(deviceId: string, e164: string): Promise<void>;
  clear(deviceId: string): Promise<void>;
}

/** Secure-store key: SecureStore allows [A-Za-z0-9._-]; device ids and kids already fit (spec §6.2). */
export function storeKey(prefix: string, ...parts: string[]): string {
  for (const p of parts) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(p)) throw new RangeError("invalid store key part");
  }
  return [prefix, ...parts].join(".");
}

/**
 * A stored counter: null when none is stored; NaN for anything that is not a plain u32, so
 * reserveCounter refuses to go on rather than restart from 0.
 */
export function parseCounterValue(raw: string | null): number | null {
  if (raw === null) return null;
  return /^(0|[1-9]\d{0,9})$/.test(raw) && Number(raw) <= U32_MAX ? Number(raw) : Number.NaN;
}

// --- counter and timestamp ------------------------------------------------------------------------------

export type ReserveResult =
  { ok: true; ctr: number } | { ok: false; error: "counter_exhausted" | "counter_store" };

/**
 * Reserves the next counter: writes max(last + 1, floor) and reads it back BEFORE the SMS is built, so a
 * crash, a cancelled composer or a failed send can skip a counter but never reuse one (the device accepts
 * only ctr > last_ctr). `floor` is the phone's unix seconds (0 when its clock is unknown): the counter is
 * then never below the time, which lets the server's kid table give the device a time-based counter floor
 * (command-protocol §9.2) after the device lost its counters. A stored value that is not a u32 stops SMS
 * until the key is provisioned again.
 */
export async function reserveCounter(
  store: SmsCounterStore,
  deviceId: string,
  kid: string,
  floor = 0,
): Promise<ReserveResult> {
  let last: number | null;
  try {
    last = await store.load(deviceId, kid);
  } catch {
    return { ok: false, error: "counter_store" };
  }
  const base = last ?? 0;
  if (!Number.isSafeInteger(base) || base < 0 || base > U32_MAX) return { ok: false, error: "counter_store" };
  if (base >= U32_MAX) return { ok: false, error: "counter_exhausted" };
  const next = Math.min(Math.max(base + 1, Number.isSafeInteger(floor) ? floor : 0), U32_MAX);
  try {
    await store.save(deviceId, kid, next);
    if ((await store.load(deviceId, kid)) !== next) return { ok: false, error: "counter_store" };
  } catch {
    return { ok: false, error: "counter_store" };
  }
  return { ok: true, ctr: next };
}

/**
 * Earliest clock the app trusts (2024-01-01); before it the SMS says ts = 0 ("unknown", spec §3), which
 * only the low-risk commands may send (UNLOCK is refused with `clock_unknown`, spec §10.6).
 */
export const MIN_TRUSTED_CLOCK_MS = Date.UTC(2024, 0, 1);

export function smsTimestamp(nowMs: number): number {
  if (!Number.isFinite(nowMs) || nowMs < MIN_TRUSTED_CLOCK_MS) return 0;
  const s = Math.floor(nowMs / 1000);
  return s > U32_MAX ? 0 : s;
}

// --- signing --------------------------------------------------------------------------------------------

export type SmsSignError =
  | "not_allowed"
  | "clock_unknown"
  | "step_up_required"
  | "not_configured"
  | "counter_exhausted"
  | "counter_store"
  | "failed";

export type SmsSignResult =
  { ok: true; text: string; ctr: number; kid: string } | { ok: false; error: SmsSignError };

export interface SmsSignerDeps {
  keys: SmsKeyStore;
  counters: SmsCounterStore;
  now?(): number;
  /**
   * Counter at least the phone's unix seconds (default true, reserveCounter's `floor`). False only replays
   * golden vectors whose counters are small.
   */
  timeCounterFloor?: boolean;
}

export interface SmsSigner {
  /** Builds one command SMS. Needs a fresh step-up proof made for `smsPurpose(deviceId, command)`. */
  sign(deviceId: string, command: CommandCode, stepUp: StepUpProof | null): Promise<SmsSignResult>;
}

export function createSmsSigner(deps: SmsSignerDeps): SmsSigner {
  const now = deps.now ?? Date.now;
  // One signing at a time, so two quick taps cannot read the same counter.
  let queue: Promise<unknown> = Promise.resolve();

  async function signOnce(deviceId: string, command: CommandCode, stepUp: StepUpProof | null) {
    if (!smsAllowed(command)) return { ok: false, error: "not_allowed" } as const;
    // UNLOCK must carry a real time (command-protocol.md §10.6): the device answers ts = 0 with EXPIRED,
    // so do not spend a counter or the confirmation on it.
    if (isHighRiskSmsCode(commandToSmsCode(command)) && smsTimestamp(now()) === 0) {
      return { ok: false, error: "clock_unknown" } as const;
    }
    if (!consumeStepUp(stepUp, smsPurpose(deviceId, command), now())) {
      return { ok: false, error: "step_up_required" } as const;
    }
    let credential: SmsCredential | null;
    try {
      credential = await deps.keys.load(deviceId);
    } catch {
      credential = null;
    }
    if (!credential) return { ok: false, error: "not_configured" } as const;
    const floor = deps.timeCounterFloor === false ? 0 : smsTimestamp(now());
    const reserved = await reserveCounter(deps.counters, deviceId, credential.kid, floor);
    if (!reserved.ok) return reserved;
    try {
      const text = encodeSms(credential.key, deviceId, {
        cmd: commandToSmsCode(command),
        kid: credential.kid,
        ctr: reserved.ctr,
        ts: smsTimestamp(now()),
      });
      return { ok: true, text, ctr: reserved.ctr, kid: credential.kid } as const;
    } catch {
      return { ok: false, error: "failed" } as const;
    }
  }

  return {
    sign(deviceId, command, stepUp) {
      const run = queue.then(() => signOnce(deviceId, command, stepUp));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

// --- replies ----------------------------------------------------------------------------------------------

export interface PendingSms {
  command: CommandCode;
  ctr: number;
}

export type SmsReplyCheck =
  | { ok: true; status: SmsReplyStatus; data: string }
  | { ok: false; error: "format" | "bad_mac" | "mismatch" };

/**
 * Checks a device reply the user pasted (`1.R.<cmd>.<ctr>.<status>.<data>.<mac>`): MAC with K_user, then
 * that it answers the SMS this phone sent (same command and counter).
 */
export function checkSmsReply(
  text: string,
  credential: SmsCredential,
  deviceId: string,
  pending: PendingSms,
): SmsReplyCheck {
  const result = verifySmsReply(text.trim(), credential.key, deviceId);
  if (!result.ok) return { ok: false, error: result.reason === "BAD_MAC" ? "bad_mac" : "format" };
  const { reply } = result;
  if (reply.ctr !== pending.ctr || smsCodeToCommand(reply.cmd) !== pending.command) {
    return { ok: false, error: "mismatch" };
  }
  return { ok: true, status: reply.status, data: reply.data };
}
