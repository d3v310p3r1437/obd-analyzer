const HEX_LOWER = "0123456789abcdef";
const HEX_UPPER = "0123456789ABCDEF";

function nibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30; // 0-9
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10; // A-F
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10; // a-f
  return -1;
}

/**
 * Parses a hex string into bytes. Whitespace (spaces, CR, LF, tabs) is ignored so ELM327-style
 * responses like `"41 0C 1A F8\r"` parse directly. Throws `RangeError` on odd length or non-hex chars.
 */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length % 2 !== 0) {
    throw new RangeError(`hex string has odd length: ${clean.length}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = nibble(clean.charCodeAt(i * 2));
    const lo = nibble(clean.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) {
      throw new RangeError(`invalid hex character near index ${i * 2}`);
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

export interface HexOptions {
  /** Emit A-F instead of a-f. */
  upper?: boolean;
  /** String inserted between bytes, e.g. `" "`. */
  separator?: string;
}

export function bytesToHex(bytes: Uint8Array, options: HexOptions = {}): string {
  const alphabet = options.upper ? HEX_UPPER : HEX_LOWER;
  const parts: string[] = [];
  for (const b of bytes) {
    parts.push(alphabet.charAt(b >> 4) + alphabet.charAt(b & 0x0f));
  }
  return parts.join(options.separator ?? "");
}
