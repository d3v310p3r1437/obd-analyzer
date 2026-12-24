import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8Encode } from "@obda/core";
import { assertId, assertKey, assertU32 } from "./validate.js";

const SALT = utf8Encode("OBDA-v1");

/**
 * K_user = HKDF-SHA256(ikm = K_dev, salt = "OBDA-v1", info, L = 32) with
 * info = "sms|" + user_id + "|" + epoch            when gen = 0 (the original derivation, unchanged), or
 * info = "sms|" + user_id + "|" + epoch + "|" + gen  when gen ≥ 1.
 * The two forms never collide: user_id cannot contain "|" and epoch/gen are plain decimals, so a 3-field
 * info is never equal to a 4-field one (command-protocol §2).
 * Bumping `epoch` revokes every key derived for the previous epoch; bumping one user's `gen` (a lost phone)
 * revokes only that user's key.
 */
export function deriveUserKey(kDev: Uint8Array, userId: string, epoch: number, gen = 0): Uint8Array {
  assertKey(kDev);
  assertId("userId", userId);
  assertU32("epoch", epoch);
  assertU32("gen", gen);
  return hkdf(sha256, kDev, SALT, utf8Encode(userKeyInfo(userId, epoch, gen)), 32);
}

/** The HKDF info string of deriveUserKey (exported for tests and other implementations). */
export function userKeyInfo(userId: string, epoch: number, gen = 0): string {
  return gen === 0 ? `sms|${userId}|${epoch}` : `sms|${userId}|${epoch}|${gen}`;
}
