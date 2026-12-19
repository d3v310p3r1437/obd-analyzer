import { p256 } from "@noble/curves/nist.js";
import { base64urlDecode, base64urlEncode, utf8Encode } from "@obda/core";
import { canonicalJson } from "./canonical-json.js";

// Signed MQTT envelope shared by commands (command-protocol.md §4) and the kid table sync (§9):
// {"payload": {...}, "sig": base64url(ECDSA P-256 / SHA-256 over canonicalJson(payload), r || s, low-S)}.
// Internal to the package: the schemas that give the payload its meaning live in mqtt.ts and kid-table.ts.

const SIG_BYTES = 64;
const PUBLIC_KEY_BYTES = 65;

/** Deterministic (RFC 6979, no extra entropy) low-S signature over canonicalJson(value), base64url r || s. */
export function signCanonical(value: unknown, secretKey: Uint8Array): string {
  const sig = p256.sign(utf8Encode(canonicalJson(value)), secretKey, {
    prehash: true,
    lowS: true,
    extraEntropy: false,
    format: "compact",
  });
  return base64urlEncode(sig);
}

/**
 * Strict ECDSA P-256 / SHA-256 verification: r and s in [1, n-1], s <= n/2 (low-S, so each
 * message has one valid signature), uncompressed pinned key. Malformed input counts as invalid.
 */
function verifyStrict(sig: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (publicKey.length !== PUBLIC_KEY_BYTES || publicKey[0] !== 0x04) return false;
  try {
    return p256.verify(sig, message, publicKey, { prehash: true, lowS: true, format: "compact" });
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type EnvelopeResult =
  { ok: true; payload: Record<string, unknown> } | { ok: false; reason: "FORMAT" | "BAD_SIGNATURE" };

/**
 * Parses (a JSON string or an already parsed value) and checks the envelope's signature: FORMAT when it is
 * not exactly {payload: object, sig: 64 bytes of base64url} or the payload is outside the canonical JSON
 * domain, BAD_SIGNATURE when the strict check against `publicKey` fails. The payload's schema is the caller's.
 */
export function openEnvelope(envelope: unknown, publicKey: Uint8Array): EnvelopeResult {
  let env = envelope;
  if (typeof env === "string") {
    try {
      env = JSON.parse(env) as unknown;
    } catch {
      return { ok: false, reason: "FORMAT" };
    }
  }
  if (!isRecord(env)) return { ok: false, reason: "FORMAT" };
  const keys = Object.keys(env).sort();
  if (keys.length !== 2 || keys[0] !== "payload" || keys[1] !== "sig") return { ok: false, reason: "FORMAT" };
  const { payload, sig } = env;
  if (!isRecord(payload) || typeof sig !== "string") return { ok: false, reason: "FORMAT" };

  let sigBytes: Uint8Array;
  let message: Uint8Array;
  try {
    sigBytes = base64urlDecode(sig);
    message = utf8Encode(canonicalJson(payload));
  } catch {
    return { ok: false, reason: "FORMAT" };
  }
  if (sigBytes.length !== SIG_BYTES) return { ok: false, reason: "FORMAT" };
  if (!verifyStrict(sigBytes, message, publicKey)) return { ok: false, reason: "BAD_SIGNATURE" };
  return { ok: true, payload };
}
