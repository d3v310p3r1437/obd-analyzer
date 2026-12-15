/** Phone number handling for OTP login. Default country: Mongolia (+976, 8-digit national numbers). */

export const DEFAULT_COUNTRY_CODE = "976";

export type PhoneParseResult =
  | { ok: true; e164: string }
  | { ok: false; reason: "invalid_phone" | "phone_not_supported" };

/**
 * Normalizes user input to E.164 ("+97699112233").
 * Accepts "99112233", "9911 2233", "+976 9911-2233", "976 99112233", "0097699112233".
 * Numbers outside `allowedCountryCodes` are refused: SMS to foreign numbers costs money and is a common
 * fraud vector ("SMS pumping").
 */
export function parsePhone(raw: string, allowedCountryCodes: readonly string[]): PhoneParseResult {
  if (raw.length > 32) return { ok: false, reason: "invalid_phone" };
  let s = raw.trim().replace(/[\s\-().]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  let digits: string;
  if (s.startsWith("+")) {
    digits = s.slice(1);
  } else if (/^\d{8}$/.test(s)) {
    digits = DEFAULT_COUNTRY_CODE + s;
  } else if (/^976\d{8}$/.test(s)) {
    digits = s;
  } else {
    return { ok: false, reason: "invalid_phone" };
  }
  // E.164: at most 15 digits; country codes never start with 0.
  if (!/^[1-9]\d{7,14}$/.test(digits)) return { ok: false, reason: "invalid_phone" };
  if (digits.startsWith(DEFAULT_COUNTRY_CODE) && !/^976[5-9]\d{7}$/.test(digits)) {
    return { ok: false, reason: "invalid_phone" };
  }
  if (!allowedCountryCodes.some((cc) => digits.startsWith(cc))) {
    return { ok: false, reason: "phone_not_supported" };
  }
  return { ok: true, e164: `+${digits}` };
}

/** "+97699112233" → "+976****2233". Safe for logs and display. */
export function maskPhone(e164: string): string {
  const digits = e164.replace(/\D/g, "");
  if (digits.length <= 7) return "*".repeat(digits.length);
  return `+${digits.slice(0, 3)}${"*".repeat(digits.length - 7)}${digits.slice(-4)}`;
}
