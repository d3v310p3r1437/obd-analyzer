// TokenStorage on expo-secure-store: iOS Keychain / Android Keystore-backed encrypted storage.
// WHEN_UNLOCKED_THIS_DEVICE_ONLY: readable only while the phone is unlocked, never restored to another
// device from a backup (the session then simply has to sign in again).

import * as SecureStore from "expo-secure-store";
import { i18n } from "../i18n";
import type { StepUpKeyStorage } from "./step-up-key";
import type { TokenStorage } from "./token-storage";

const KEY = "obda.session.v1";
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const secureTokenStorage: TokenStorage = {
  load: () => SecureStore.getItemAsync(KEY, OPTIONS),
  save: (value) => SecureStore.setItemAsync(KEY, value, OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};

/**
 * The session's step-up secret key (server-checked step-up). Stored so that every read needs the user: with
 * `requireAuthentication` the Keychain/Keystore itself shows Face ID / Touch ID / the fingerprint prompt
 * before it hands the key out (security review 2026-12: the key must prove the person, not only the phone).
 * On Android the prompt also appears when the key is saved at sign-in. Changing the enrolled biometrics
 * invalidates the key: the app then asks to sign in again.
 *
 * A phone with no biometrics (only a screen PIN/passcode) cannot hold such a key; there it is kept like the
 * refresh token, but only while a passcode is set (iOS), and the app's own biometric/PIN gate (step-up.ts)
 * stays the user check. SECURITY.md §3 names this residual risk. Version 2 of the key name: a key saved by
 * an older build without the protection is never read, only deleted.
 */
const STEP_UP_KEY = "obda.stepupkey.v2";
const OLD_STEP_UP_KEY = "obda.stepupkey.v1";

function stepUpOptions(): SecureStore.SecureStoreOptions {
  let biometric: boolean;
  try {
    biometric = SecureStore.canUseBiometricAuthentication();
  } catch {
    biometric = false;
  }
  return biometric
    ? {
        keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
        requireAuthentication: true,
        authenticationPrompt: i18n.t("auth.stepUpKeyPrompt"),
      }
    : { keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY };
}

export const secureStepUpKeyStorage: StepUpKeyStorage = {
  // A cancelled or failed prompt rejects: the caller treats it as "no key" (sign in again or try again).
  load: () => SecureStore.getItemAsync(STEP_UP_KEY, stepUpOptions()),
  save: async (value) => {
    await SecureStore.deleteItemAsync(OLD_STEP_UP_KEY, OPTIONS).catch(() => undefined);
    await SecureStore.setItemAsync(STEP_UP_KEY, value, stepUpOptions());
  },
  clear: async () => {
    await SecureStore.deleteItemAsync(OLD_STEP_UP_KEY, OPTIONS).catch(() => undefined);
    await SecureStore.deleteItemAsync(STEP_UP_KEY, stepUpOptions());
  },
};
