export const U32_MAX = 0xffffffff;

/** Identifiers embedded in `|`-separated MAC/HKDF inputs must not contain the separator. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KID_RE = /^[0-9a-z]{1,8}$/;
/** Canonical unsigned decimal: no sign, no leading zeros. */
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

export function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= U32_MAX;
}

export function assertU32(name: string, value: number): void {
  if (!isU32(value)) throw new RangeError(`${name} must be an integer in 0..${U32_MAX}`);
}

export function assertId(name: string, value: string): void {
  if (!ID_RE.test(value)) throw new RangeError(`${name} must match ${ID_RE}`);
}

export function isKid(value: string): boolean {
  return KID_RE.test(value);
}

export function assertKid(value: string): void {
  if (!isKid(value)) throw new RangeError(`kid must match ${KID_RE}`);
}

export function assertKey(value: Uint8Array): void {
  if (value.length !== 32) throw new RangeError("key must be 32 bytes");
}

/** Parses a canonical decimal u32, or returns undefined. */
export function parseU32(text: string): number | undefined {
  if (!DECIMAL_RE.test(text) || text.length > 10) return undefined;
  const n = Number(text);
  return n <= U32_MAX ? n : undefined;
}
