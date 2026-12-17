// Text helpers shared by retrieval, safety rules and prompts. Pure functions, React Native safe.

/** Lower-case, NFC, collapse whitespace. Keeps Cyrillic (Mongolian) and Latin letters and digits. */
export function normalizeText(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Word tokens: runs of letters/digits (any script). */
export function tokenize(text: string): string[] {
  return normalizeText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const VIN_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
// 8+ digits, optionally with +, spaces or dashes in between: phone numbers, card or account numbers.
const LONG_NUMBER_RE = /\+?\d(?:[\s-]?\d){7,}/g;

/**
 * Removes personal identifiers from free text before it leaves the device or server (LLM prompts, logs):
 * VINs, e-mail addresses and long digit runs (phone, card, account numbers). CLAUDE.md rule 6.
 */
export function scrubPersonalData(text: string): string {
  return text
    .replace(VIN_RE, (m) => (/\d/.test(m) && /[a-z]/i.test(m) ? "[VIN]" : m))
    .replace(EMAIL_RE, "[email]")
    .replace(LONG_NUMBER_RE, "[number]");
}

/** Removes control characters (except newline and tab) and trims to `max` characters. */
export function cleanUserText(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}
