import { z } from "zod";
import { randomBytes } from "../shared/crypto.js";

/**
 * Device ids and the one-time claim code printed on the device label (docs/specs/device-provisioning.md).
 */

/** command-protocol §6.2: `[A-Za-z0-9_-]{1,64}` (no `|`, so ids cannot collide in MAC/HKDF inputs). */
export const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const deviceIdSchema = z.string().regex(DEVICE_ID, "device id");

/** Crockford base32: no I, L, O, U, so the code is easy to read off a label and type. */
export const CLAIM_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 12 symbols × 5 bits = 60 bits of entropy. */
export const CLAIM_CODE_LENGTH = 12;
const CLAIM_CODE = new RegExp(`^[${CLAIM_CODE_ALPHABET}]{${CLAIM_CODE_LENGTH}}$`);

/** Upper case, without spaces or dashes; O→0 and I/L→1 as Crockford decoding does. */
export function normalizeClaimCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

export const claimCodeSchema = z
  .string()
  .max(32)
  .transform(normalizeClaimCode)
  .pipe(z.string().regex(CLAIM_CODE, "claim code"));

/**
 * A new claim code from the CSPRNG, formatted "XXXX-XXXX-XXXX" for the label. 256 is a multiple of 32,
 * so taking the low 5 bits of each random byte is uniform (no modulo bias). Used by the factory
 * provisioning tool; the server stores only a keyed hash of the code.
 */
export function generateClaimCode(): string {
  const bytes = randomBytes(CLAIM_CODE_LENGTH);
  let code = "";
  for (const b of bytes) code += CLAIM_CODE_ALPHABET[b & 31] ?? "";
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}
