// The session's step-up key (server-checked step-up, proposal in docs/specs/device-provisioning.md §9).
// At OTP sign-in the app makes a P-256 key pair and sends the public key with the code; the server enrolls
// it for that session only. Before UNLOCK / ENGINE_* and before fetching the SMS key the app confirms the
// user with biometrics/PIN on the phone and then signs a server challenge with this key.
// SECURITY-REVIEW: the secret key lives only in the secure store (Keychain/Keystore-backed, this device
// only) and in memory while signing; it is never logged or put into observable state. No crypto is
// written here (@obda/protocol / @noble/curves, CLAUDE.md rule 5).

import { base64urlDecode, base64urlEncode } from "@obda/core";
import { stepUpPublicKey, stepUpSecretKeyFromSeed } from "@obda/protocol";
import { z } from "zod";

/** A CSPRNG, or null when the platform has none (then no key is made: fail closed, never Math.random). */
export type SecureRandom = ((length: number) => Uint8Array) | null;

/** `crypto.getRandomValues` when the JS runtime provides it. */
export function platformSecureRandom(): SecureRandom {
  const c = (globalThis as { crypto?: { getRandomValues?<T extends Uint8Array>(a: T): T } }).crypto;
  const fill = c?.getRandomValues;
  if (typeof fill !== "function") return null;
  return (length) => fill.call(c, new Uint8Array(length));
}

export interface StepUpKeyPair {
  secretKey: Uint8Array;
  /** Uncompressed SEC1 point, base64url (87 characters): what the server stores. */
  publicKey: string;
}

/** A new key pair, or null without a CSPRNG or when key generation fails. */
export function newStepUpKeyPair(random: SecureRandom): StepUpKeyPair | null {
  if (random === null) return null;
  try {
    const seed = random(48);
    if (seed.length !== 48) return null;
    const secretKey = stepUpSecretKeyFromSeed(seed);
    seed.fill(0);
    return { secretKey, publicKey: base64urlEncode(stepUpPublicKey(secretKey)) };
  } catch {
    return null;
  }
}

/** The enrolled key of one session, as the signing code needs it. */
export interface SessionStepUpKey {
  sessionId: string;
  userId: string;
  secretKey: Uint8Array;
}

const storedKeySchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
  sk: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export function serializeStepUpKey(key: SessionStepUpKey): string {
  if (key.secretKey.length !== 32) throw new RangeError("invalid step-up key");
  return JSON.stringify({
    v: 1,
    sessionId: key.sessionId,
    userId: key.userId,
    sk: base64urlEncode(key.secretKey),
  });
}

/** null for anything that is not a stored key of this format. */
export function parseStepUpKey(raw: string | null): SessionStepUpKey | null {
  if (raw === null || raw.length > 512) return null;
  try {
    const parsed = storedKeySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const secretKey = base64urlDecode(parsed.data.sk);
    if (secretKey.length !== 32) return null;
    return { sessionId: parsed.data.sessionId, userId: parsed.data.userId, secretKey };
  } catch {
    return null;
  }
}

/** Same contract as TokenStorage: one small value in the secure store. */
export interface StepUpKeyStorage {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
}
