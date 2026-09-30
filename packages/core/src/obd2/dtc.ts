const SYSTEMS = "PCBU";

/**
 * Decodes a 2-byte SAE J2012 DTC (e.g. 01 33 -> "P0133"). Returns null for 00 00 (no code / padding).
 * Full DTC handling (Mode 03/07/0A, per-ECU grouping) lives in P1-04.
 */
export function decodeDtc(bytes: Uint8Array): string | null {
  if (bytes.length !== 2) throw new RangeError("a DTC is 2 bytes");
  const a = bytes[0] as number;
  const b = bytes[1] as number;
  if (a === 0 && b === 0) return null;
  const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, "0");
  return `${SYSTEMS.charAt(a >> 6)}${(a >> 4) & 0x3}${hex(a & 0x0f, 1)}${hex(b, 2)}`;
}
