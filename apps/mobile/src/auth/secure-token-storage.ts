// TokenStorage on expo-secure-store: iOS Keychain / Android Keystore-backed encrypted storage.
// WHEN_UNLOCKED_THIS_DEVICE_ONLY: readable only while the phone is unlocked, never restored to another
// device from a backup (the session then simply has to sign in again).

import * as SecureStore from "expo-secure-store";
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

/** The session's step-up secret key (server-checked step-up): same protection as the refresh token. */
const STEP_UP_KEY = "obda.stepupkey.v1";

export const secureStepUpKeyStorage: StepUpKeyStorage = {
  load: () => SecureStore.getItemAsync(STEP_UP_KEY, OPTIONS),
  save: (value) => SecureStore.setItemAsync(STEP_UP_KEY, value, OPTIONS),
  clear: () => SecureStore.deleteItemAsync(STEP_UP_KEY, OPTIONS),
};
