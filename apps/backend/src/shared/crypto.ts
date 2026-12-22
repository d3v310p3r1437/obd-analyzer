import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlEncode, bytesToHex, constantTimeEqual, utf8Encode } from "@obda/core";

/**
 * Server-side keys, all derived from one root secret with HKDF-SHA256 (CLAUDE.md rule 5: no hand-rolled
 * crypto; primitives come from @noble/hashes). Each purpose gets its own key so a hash made for one
 * purpose can never be replayed as another.
 */
export interface ServerKeys {
  /** OTP code hashes (the "pepper"). */
  otp: Uint8Array;
  /** Access/refresh token hashes. */
  token: Uint8Array;
  /** Share link token hashes. */
  share: Uint8Array;
  /** Phone number lookup keys. */
  phone: Uint8Array;
  /** VIN matching hashes. */
  vin: Uint8Array;
  /** Device claim code hashes (the code printed on a telematics device). */
  deviceClaim: Uint8Array;
  /** Key ids (kid) of users on their devices (remote commands). */
  commandKid: Uint8Array;
  /** Rate limit keys stored in the shared (PostgreSQL) limiter: they hold client IPs and ids. */
  rateLimit: Uint8Array;
}

const SALT = utf8Encode("OBDA-backend-v1");

export function deriveServerKeys(rootSecret: Uint8Array): ServerKeys {
  if (rootSecret.length < 32) throw new RangeError("server secret must be at least 32 bytes");
  const derive = (purpose: string) => hkdf(sha256, rootSecret, SALT, utf8Encode(`key|${purpose}`), 32);
  return {
    otp: derive("otp"),
    token: derive("token"),
    share: derive("share"),
    phone: derive("phone"),
    vin: derive("vin"),
    deviceClaim: derive("device-claim"),
    commandKid: derive("command-kid"),
    rateLimit: derive("rate-limit"),
  };
}

/**
 * HMAC-SHA256 over length-prefixed parts (so ["ab", "c"] and ["a", "bc"] differ). Returns lower-case hex.
 */
export function keyedHash(key: Uint8Array, ...parts: string[]): string {
  const message = parts.map((p) => `${p.length}:${p}`).join("|");
  return bytesToHex(hmac(sha256, key, utf8Encode(message)));
}

/** Constant-time comparison of two hashes (hex strings). Length is not secret. */
export function hashesEqual(a: string, b: string): boolean {
  return constantTimeEqual(utf8Encode(a), utf8Encode(b));
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/** Opaque bearer token: `<prefix>_` + 32 random bytes in base64url (43 chars). */
export function randomToken(prefix: string): string {
  return `${prefix}_${base64urlEncode(randomBytes(32))}`;
}

/**
 * Uniformly random decimal code from a CSPRNG. Uses rejection sampling so that every code is equally
 * likely (no modulo bias).
 */
export function randomDigits(digits: number): string {
  if (!Number.isInteger(digits) || digits < 4 || digits > 9) throw new RangeError("digits must be 4..9");
  const range = 10 ** digits;
  const limit = Math.floor(0x1_0000_0000 / range) * range;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const value = buf[0] as number;
    if (value < limit) return (value % range).toString().padStart(digits, "0");
  }
}

export function randomUuid(): string {
  return crypto.randomUUID();
}
