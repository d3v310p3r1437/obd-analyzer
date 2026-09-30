const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const LOOKUP: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET.charCodeAt(i)] = i;
  return table;
})();

/** RFC 4648 §5 base64url encoding without padding. */
export function base64urlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out +=
      ALPHABET.charAt(n >> 18) +
      ALPHABET.charAt((n >> 12) & 63) +
      ALPHABET.charAt((n >> 6) & 63) +
      ALPHABET.charAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63);
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63) + ALPHABET.charAt((n >> 6) & 63);
  }
  return out;
}

/**
 * Strict base64url decoder: no padding, url-safe alphabet only, and canonical encoding
 * (unused trailing bits must be zero) so each byte string has exactly one accepted encoding.
 */
export function base64urlDecode(text: string): Uint8Array {
  if (text.length % 4 === 1) {
    throw new RangeError("invalid base64url length");
  }
  const values = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const v = code < 128 ? (LOOKUP[code] as number) : -1;
    if (v < 0) {
      throw new RangeError(`invalid base64url character at index ${i}`);
    }
    values[i] = v;
  }

  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let o = 0;
  let i = 0;
  const v = (k: number): number => values[k] as number;
  for (; i + 4 <= values.length; i += 4) {
    const n = (v(i) << 18) | (v(i + 1) << 12) | (v(i + 2) << 6) | v(i + 3);
    out[o++] = n >> 16;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  const rest = values.length - i;
  if (rest === 2) {
    if ((v(i + 1) & 0x0f) !== 0) throw new RangeError("non-canonical base64url trailing bits");
    out[o] = (v(i) << 2) | (v(i + 1) >> 4);
  } else if (rest === 3) {
    if ((v(i + 2) & 0x03) !== 0) throw new RangeError("non-canonical base64url trailing bits");
    const n = (v(i) << 10) | (v(i + 1) << 4) | (v(i + 2) >> 2);
    out[o++] = n >> 8;
    out[o] = n & 0xff;
  }
  return out;
}
