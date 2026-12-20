// Web build of ./secure-token-storage.ts. A browser has no Keychain/Keystore, so the session is kept in
// sessionStorage: it survives a page reload but is gone when the tab or window closes, and other tabs
// and sites cannot read it. Anything running on this origin (e.g. an injected script) could read it,
// which is why it is not localStorage and why the PWA ships a strict Content-Security-Policy.
// SECURITY-REVIEW: refresh token and step-up key storage in the browser. A backend-set httpOnly cookie for the
// refresh token, and a non-extractable WebCrypto key for step-up, would be stronger.

import type { StepUpKeyStorage } from "./step-up-key";
import type { TokenStorage } from "./token-storage";

const KEY = "obda.session.v1";

function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export const secureTokenStorage: TokenStorage = {
  load: () => Promise.resolve(storage()?.getItem(KEY) ?? null),
  save: (value) => {
    storage()?.setItem(KEY, value);
    return Promise.resolve();
  },
  clear: () => {
    storage()?.removeItem(KEY);
    return Promise.resolve();
  },
};

/** The session's step-up secret key (server-checked step-up): kept like the refresh token, per tab. */
const STEP_UP_KEY = "obda.stepupkey.v1";

export const secureStepUpKeyStorage: StepUpKeyStorage = {
  load: () => Promise.resolve(storage()?.getItem(STEP_UP_KEY) ?? null),
  save: (value) => {
    storage()?.setItem(STEP_UP_KEY, value);
    return Promise.resolve();
  },
  clear: () => {
    storage()?.removeItem(STEP_UP_KEY);
    return Promise.resolve();
  },
};
