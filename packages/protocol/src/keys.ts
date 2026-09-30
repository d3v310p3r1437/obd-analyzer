import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8Encode } from "@obda/core";
import { assertId, assertKey, assertU32 } from "./validate.js";

const SALT = utf8Encode("OBDA-v1");

/**
 * K_user = HKDF-SHA256(ikm = K_dev, salt = "OBDA-v1", info = "sms|" + user_id + "|" + epoch, L = 32).
 * Bumping `epoch` revokes every key derived for the previous epoch.
 */
export function deriveUserKey(kDev: Uint8Array, userId: string, epoch: number): Uint8Array {
  assertKey(kDev);
  assertId("userId", userId);
  assertU32("epoch", epoch);
  return hkdf(sha256, kDev, SALT, utf8Encode(`sms|${userId}|${epoch}`), 32);
}
