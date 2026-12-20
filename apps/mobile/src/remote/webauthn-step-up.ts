// Step-up on the web with WebAuthn: the browser's platform authenticator (Windows Hello, Touch ID / Face
// ID in Safari, Android screen lock in Chrome) with user verification required. This is the web
// counterpart of the phone's biometric/PIN prompt (SECURITY.md §3) and, like it, is a local gate in front
// of the request; the server must keep enforcing its own rules.
// The first confirmation registers a local credential for this site (userVerification: "required");
// later ones ask for an assertion with that credential. Both prompts need the user's fingerprint, face or
// device PIN, and the authenticator data must carry the "user verified" flag.
// SECURITY-REVIEW: web step-up.

import type { StepUpAuthenticator, StepUpFailure, StepUpOutcome } from "./step-up";

const CREDENTIAL_KEY = "obda.stepup.credential.v1";
const TIMEOUT_MS = 60_000;
/** authenticatorData flags byte (offset 32): bit 2 = UV (user verified). */
const FLAG_UV = 0x04;

export interface WebAuthnDeps {
  credentials: Pick<CredentialsContainer, "create" | "get"> | null;
  /** PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable */
  platformAvailable: (() => Promise<boolean>) | null;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  random(n: number): Uint8Array<ArrayBuffer>;
  rpName: string;
}

export function userVerified(authenticatorData: ArrayBuffer): boolean {
  const flags = new Uint8Array(authenticatorData)[32];
  return flags !== undefined && (flags & FLAG_UV) !== 0;
}

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function fromB64u(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function failureOf(e: unknown): StepUpFailure {
  const name = e instanceof Error ? e.name : "";
  switch (name) {
    case "NotAllowedError":
    case "AbortError":
      return "cancelled";
    case "SecurityError":
    case "NotSupportedError":
      return "unavailable";
    default:
      return "failed";
  }
}

export function createWebAuthnStepUp(deps: WebAuthnDeps): StepUpAuthenticator {
  return {
    async availability() {
      if (!deps.credentials || !deps.platformAvailable) return "unavailable";
      try {
        return (await deps.platformAvailable()) ? "ready" : "not_enrolled";
      } catch {
        return "unavailable";
      }
    },
    async authenticate(): Promise<StepUpOutcome> {
      const credentials = deps.credentials;
      if (!credentials) return { ok: false, reason: "unavailable" };
      const challenge = deps.random(32);
      const stored = deps.storage?.getItem(CREDENTIAL_KEY) ?? null;
      const id = stored === null ? null : fromB64u(stored);
      try {
        if (id === null) {
          const created = (await credentials.create({
            publicKey: {
              challenge,
              rp: { name: deps.rpName },
              user: { id: deps.random(16), name: "step-up", displayName: deps.rpName },
              pubKeyCredParams: [
                { type: "public-key", alg: -7 },
                { type: "public-key", alg: -257 },
              ],
              authenticatorSelection: {
                authenticatorAttachment: "platform",
                userVerification: "required",
                residentKey: "discouraged",
              },
              timeout: TIMEOUT_MS,
              attestation: "none",
            },
          })) as PublicKeyCredential | null;
          if (!created) return { ok: false, reason: "cancelled" };
          const response = created.response as AuthenticatorAttestationResponse;
          const authData = response.getAuthenticatorData?.();
          if (!authData || !userVerified(authData)) return { ok: false, reason: "failed" };
          deps.storage?.setItem(CREDENTIAL_KEY, b64u(new Uint8Array(created.rawId)));
          return { ok: true };
        }
        const asserted = (await credentials.get({
          publicKey: {
            challenge,
            allowCredentials: [{ type: "public-key", id }],
            userVerification: "required",
            timeout: TIMEOUT_MS,
          },
        })) as PublicKeyCredential | null;
        if (!asserted) return { ok: false, reason: "cancelled" };
        const response = asserted.response as AuthenticatorAssertionResponse;
        return userVerified(response.authenticatorData) ? { ok: true } : { ok: false, reason: "failed" };
      } catch (e) {
        return { ok: false, reason: failureOf(e) };
      }
    },
  };
}
