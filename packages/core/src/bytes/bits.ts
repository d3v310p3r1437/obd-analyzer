/** True if bit `bit` (0 = LSB) of a 32-bit unsigned value is set. */
export function getBit(value: number, bit: number): boolean {
  return getBits(value, bit, 1) === 1;
}

/** Extracts `length` bits starting at `lsb` (0 = LSB) from a 32-bit unsigned value. */
export function getBits(value: number, lsb: number, length: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`value ${value} is not a u32`);
  }
  if (!Number.isInteger(lsb) || !Number.isInteger(length) || lsb < 0 || length < 1 || lsb + length > 32) {
    throw new RangeError(`invalid bit range lsb=${lsb} length=${length}`);
  }
  // `>>>` keeps the value unsigned; modulo avoids 32-bit signed mask pitfalls.
  return (value >>> lsb) % 2 ** length;
}

function checkMsbRange(bytes: Uint8Array, bitOffset: number, length: number): void {
  if (
    !Number.isInteger(bitOffset) ||
    !Number.isInteger(length) ||
    bitOffset < 0 ||
    length < 1 ||
    length > 32 ||
    bitOffset + length > bytes.length * 8
  ) {
    throw new RangeError(`invalid bit range offset=${bitOffset} length=${length} (bits ${bytes.length * 8})`);
  }
}

/**
 * Tests bit `index` counted MSB-first across the byte array (bit 0 = MSB of byte 0).
 * This matches the OBD-II "supported PIDs" bitmap layout.
 */
export function testBitMsb(bytes: Uint8Array, index: number): boolean {
  return readBitsMsb(bytes, index, 1) === 1;
}

/** Reads a big-endian field of `length` (1..32) bits starting at MSB-first bit offset `bitOffset`. */
export function readBitsMsb(bytes: Uint8Array, bitOffset: number, length: number): number {
  checkMsbRange(bytes, bitOffset, length);
  let result = 0;
  for (let i = bitOffset; i < bitOffset + length; i++) {
    const byte = bytes[i >> 3] as number;
    const bit = (byte >> (7 - (i & 7))) & 1;
    result = result * 2 + bit;
  }
  return result;
}
