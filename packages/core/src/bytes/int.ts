function checkRead(bytes: Uint8Array, offset: number, size: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset + size > bytes.length) {
    throw new RangeError(`cannot read ${size} byte(s) at offset ${offset} (length ${bytes.length})`);
  }
}

function checkValue(value: number, max: number): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`value ${value} out of range 0..${max}`);
  }
}

// Bounds are checked above, so indexed reads below are always defined.
function at(bytes: Uint8Array, i: number): number {
  return bytes[i] as number;
}

export function readU8(bytes: Uint8Array, offset = 0): number {
  checkRead(bytes, offset, 1);
  return at(bytes, offset);
}

export function readU16BE(bytes: Uint8Array, offset = 0): number {
  checkRead(bytes, offset, 2);
  return (at(bytes, offset) << 8) | at(bytes, offset + 1);
}

export function readU16LE(bytes: Uint8Array, offset = 0): number {
  checkRead(bytes, offset, 2);
  return at(bytes, offset) | (at(bytes, offset + 1) << 8);
}

export function readU32BE(bytes: Uint8Array, offset = 0): number {
  checkRead(bytes, offset, 4);
  return (
    ((at(bytes, offset) << 24) |
      (at(bytes, offset + 1) << 16) |
      (at(bytes, offset + 2) << 8) |
      at(bytes, offset + 3)) >>>
    0
  );
}

export function readU32LE(bytes: Uint8Array, offset = 0): number {
  checkRead(bytes, offset, 4);
  return (
    (at(bytes, offset) |
      (at(bytes, offset + 1) << 8) |
      (at(bytes, offset + 2) << 16) |
      (at(bytes, offset + 3) << 24)) >>>
    0
  );
}

export function u16BE(value: number): Uint8Array {
  checkValue(value, 0xffff);
  return new Uint8Array([value >>> 8, value & 0xff]);
}

export function u16LE(value: number): Uint8Array {
  checkValue(value, 0xffff);
  return new Uint8Array([value & 0xff, value >>> 8]);
}

export function u32BE(value: number): Uint8Array {
  checkValue(value, 0xffffffff);
  return new Uint8Array([value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function u32LE(value: number): Uint8Array {
  checkValue(value, 0xffffffff);
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24]);
}
