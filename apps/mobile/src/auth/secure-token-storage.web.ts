// Web build of ./secure-token-storage.ts. A browser has no Keychain/Keystore, so the session is kept in
// sessionStorage: it survives a page reload but is gone when the tab or window closes, and other tabs
// and sites cannot read it. Anything running on this origin (e.g. an injected script) could read it,
// which is why it is not localStorage and why the PWA ships a strict Content-Security-Policy.
// SECURITY-REVIEW: refresh token storage in the browser. A backend-set httpOnly cookie would be stronger.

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
