// Phone numbers for OTP sign-in. Mirrors apps/backend/src/shared/phone.ts so obvious typos are caught
// before an SMS is requested; the server stays the authority (it also limits the allowed countries).
// Phone numbers are personal data: never log them; show them only masked.

export const DEFAULT_COUNTRY_CODE = "976";

export type PhoneResult = { ok: true; e164: string } | { ok: false; reason: "invalid_phone" };

/**
 * Normalizes user input to E.164 ("+97699112233").
 * Accepts "99112233", "9911 2233", "+976 9911-2233", "976 99112233", "0097699112233".
 */
export function normalizePhone(raw: string): PhoneResult {
  if (raw.length > 32) return { ok: false, reason: "invalid_phone" };
  let s = raw.trim().replace(/[\s\-().]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  let digits: string;
  if (s.startsWith("+")) digits = s.slice(1);
  else if (/^\d{8}$/.test(s)) digits = DEFAULT_COUNTRY_CODE + s;
  else if (/^976\d{8}$/.test(s)) digits = s;
  else return { ok: false, reason: "invalid_phone" };
  if (!/^[1-9]\d{7,14}$/.test(digits)) return { ok: false, reason: "invalid_phone" };
  if (digits.startsWith(DEFAULT_COUNTRY_CODE) && !/^976[5-9]\d{7}$/.test(digits)) {
    return { ok: false, reason: "invalid_phone" };
  }
  return { ok: true, e164: `+${digits}` };
}

/** "+97699112233" → "+976****2233" (same as the backend's maskPhone). */
export function maskPhone(e164: string): string {
  const digits = e164.replace(/\D/g, "");
  if (digits.length <= 7) return "*".repeat(digits.length);
  return `+${digits.slice(0, 3)}${"*".repeat(digits.length - 7)}${digits.slice(-4)}`;
}

/** The backend's OTP format: 6 digits. Spaces are ignored. */
export function normalizeOtpCode(raw: string): string | null {
  const s = raw.replace(/\s+/g, "");
  return /^\d{6}$/.test(s) ? s : null;
}
