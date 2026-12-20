// SMS key (K_user) provisioning on the phone (proposal, docs/specs/device-provisioning.md §9): the server
// derives K_user for this user and the device's current key epoch and delivers it once, after a
// biometric/PIN step-up that the server checks. Pure rules here; remote-store.ts runs the flow.
// SECURITY-REVIEW: the key goes from the response straight into the secure store (SmsKeyStore); the
// counter starts at the server's floor so a re-fetched key never repeats a counter the device has seen.

import { base64urlDecode } from "@obda/core";
import type { SmsKeyGrant, SmsKeyStatus } from "../api/schemas";
import { ApiError } from "../api/http";
import { type SmsCounterStore, type SmsCredential, type SmsKeyStore, U32_MAX } from "./sms";

export type SmsKeySetupError =
  /** The server delivers no SMS keys (no vault configured) or not for this device. */
  "key_unavailable" | "key_not_found" | "key_rate_limited" | "key_network" | "key_setup_failed";

/** Local and server step-up purpose of the SMS key fetch (`smskey:<device>`, @obda/protocol). */
export function smsKeyPurpose(deviceId: string): string {
  return `smskey:${deviceId}`;
}

/** The credential in a grant, or null when the grant is not for this device or the key is malformed. */
export function credentialFromGrant(deviceId: string, grant: SmsKeyGrant): SmsCredential | null {
  if (grant.deviceId !== deviceId || !/^[0-9a-z]{1,8}$/.test(grant.kid)) return null;
  let key: Uint8Array;
  try {
    key = base64urlDecode(grant.key);
  } catch {
    return null;
  }
  return key.length === 32 ? { kid: grant.kid, key } : null;
}

export type ApplyGrantResult = "ok" | "invalid" | "store_failed";

/**
 * Stores a delivered key: first the counter (at least the server's floor, never lower than what this
 * phone already used for the kid), read back, then the key. A failure leaves no usable key behind.
 */
export async function applySmsKeyGrant(
  keys: SmsKeyStore,
  counters: SmsCounterStore,
  deviceId: string,
  grant: SmsKeyGrant,
): Promise<ApplyGrantResult> {
  const credential = credentialFromGrant(deviceId, grant);
  if (credential === null) return "invalid";
  try {
    const last = await counters.load(deviceId, credential.kid);
    const base = last !== null && Number.isSafeInteger(last) && last >= 0 && last <= U32_MAX ? last : 0;
    const floor = Math.min(Math.max(base, grant.ctrFloor), U32_MAX);
    await counters.save(deviceId, credential.kid, floor);
    if ((await counters.load(deviceId, credential.kid)) !== floor) return "store_failed";
    await keys.save(deviceId, credential);
    return "ok";
  } catch {
    await keys.clear(deviceId).catch(() => undefined);
    return "store_failed";
  }
}

export type SmsKeyState = "unknown" | "disabled" | "missing" | "ready" | "rotated";

/**
 * What the stored key is worth given the server's view (null = not asked or unreachable). A stored key
 * for another kid belongs to an older ownership period (epoch): drop it.
 */
export function reconcileSmsKey(
  storedKid: string | null,
  status: SmsKeyStatus | null,
): { state: SmsKeyState; drop: boolean } {
  if (status === null) return { state: storedKid !== null ? "ready" : "unknown", drop: false };
  if (storedKid !== null && storedKid !== status.kid) {
    return { state: status.enabled ? "rotated" : "disabled", drop: true };
  }
  if (storedKid !== null) return { state: "ready", drop: false };
  return { state: status.enabled ? "missing" : "disabled", drop: false };
}

export function smsKeyErrorOf(err: unknown): SmsKeySetupError {
  if (!(err instanceof ApiError)) return "key_setup_failed";
  switch (err.code) {
    case "unavailable":
      return "key_unavailable";
    case "not_found":
      return "key_not_found";
    case "rate_limited":
      return "key_rate_limited";
    case "network":
    case "timeout":
      return "key_network";
    default:
      return "key_setup_failed";
  }
}
