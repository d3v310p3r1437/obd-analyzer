import { base64urlDecode, base64urlEncode } from "./base64url.js";

const STANDARD_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** RFC 4648 §4 base64 with padding (react-native-ble-plx exchanges values in this form). */
export function base64Encode(bytes: Uint8Array): string {
  const url = base64urlEncode(bytes).replace(/-/g, "+").replace(/_/g, "/");
  return url + "=".repeat((4 - (url.length % 4)) % 4);
}

/** Strict decoder: standard alphabet, correct padding, canonical trailing bits. */
export function base64Decode(text: string): Uint8Array {
  if (text.length % 4 !== 0 || !STANDARD_RE.test(text)) {
    throw new RangeError("invalid base64");
  }
  const unpadded = text.replace(/=+$/, "");
  return base64urlDecode(unpadded.replace(/\+/g, "-").replace(/\//g, "_"));
}
