// Web build of ./step-up-expo.ts: WebAuthn platform authenticator (see ./webauthn-step-up.ts).
// SECURITY-REVIEW.
import { createWebAuthnStepUp } from "./webauthn-step-up";

const pkc = (
  globalThis as {
    PublicKeyCredential?: { isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> };
  }
).PublicKeyCredential;
const uvpaa = pkc?.isUserVerifyingPlatformAuthenticatorAvailable?.bind(pkc) ?? null;

export const expoStepUp = createWebAuthnStepUp({
  credentials: typeof navigator !== "undefined" && navigator.credentials ? navigator.credentials : null,
  platformAvailable: uvpaa,
  storage: (() => {
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  })(),
  random: (n) => crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n))),
  rpName: "OBD Туслах",
});
