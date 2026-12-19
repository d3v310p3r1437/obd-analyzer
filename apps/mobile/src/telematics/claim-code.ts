// Device id and one-time claim code from the device label (docs/specs/device-provisioning.md §1, §3).
// Mirrors apps/backend/src/devices/claim-code.ts; the server stays the authority.

/** command-protocol §6.2. */
export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Crockford base32: no I, L, O, U. */
export const CLAIM_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 12 symbols × 5 bits = 60 bits. */
export const CLAIM_CODE_LENGTH = 12;
const CLAIM_CODE_RE = new RegExp(`^[${CLAIM_CODE_ALPHABET}]{${CLAIM_CODE_LENGTH}}$`);

export function normalizeDeviceId(raw: string): string | null {
  const s = raw.trim();
  return DEVICE_ID_RE.test(s) ? s : null;
}

/** Upper case, without spaces or dashes; O→0 and I/L→1 as Crockford decoding does. */
export function normalizeClaimCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** The normalized code when it has the label's format, else null. */
export function parseClaimCode(raw: string): string | null {
  if (raw.length > 32) return null;
  const code = normalizeClaimCode(raw);
  return CLAIM_CODE_RE.test(code) ? code : null;
}

/**
 * Formats what the user typed as the label shows it ("XXXX-XXXX-XXXX") while typing. Characters that
 * can never be part of a code are dropped; the result is at most 14 characters.
 */
export function formatClaimCodeInput(raw: string): string {
  const symbols = [...normalizeClaimCode(raw)]
    .filter((c) => CLAIM_CODE_ALPHABET.includes(c))
    .slice(0, CLAIM_CODE_LENGTH)
    .join("");
  return symbols.match(/.{1,4}/g)?.join("-") ?? "";
}
