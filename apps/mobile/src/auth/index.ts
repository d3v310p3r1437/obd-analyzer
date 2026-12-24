// App wiring of the backend client and the signed-in session (P2-07 OTP login, P3-07).
// Importing this module installs the session as the AI screen's token provider.

import { Platform } from "react-native";
import { useStore } from "zustand";
import { setSessionTokenProvider } from "../ai";
import { createAuthApi } from "../api/endpoints";
import { createApiClient } from "../api/http";
import { API_URL } from "../config";
import { CLIENT_KIND } from "../platform/client-kind";
import { secureStepUpKeyStorage, secureTokenStorage } from "./secure-token-storage";
import { platformSecureRandom } from "./step-up-key";
import { createSessionStore, type SessionState } from "./session-store";

export { maskPhone } from "./phone";
export type { LoginError, SessionState } from "./session-store";

export const apiClient = createApiClient({
  apiUrl: API_URL,
  fetch: (url, init) => fetch(url, init),
  tokens: {
    getAccessToken: () => sessionStore.getState().getAccessToken(),
    invalidateAccessToken: (token) => sessionStore.getState().invalidateAccessToken(token),
  },
});

/** Whether this build has a usable EXPO_PUBLIC_API_URL; without it sign-in and T2 devices are unavailable. */
export const BACKEND_CONFIGURED = apiClient.baseUrl !== null;

export const sessionStore = createSessionStore({
  api: createAuthApi(apiClient),
  storage: secureTokenStorage,
  // Generic platform name only: the session list on the server never shows a personal device name.
  deviceName: Platform.OS === "ios" ? "iOS" : Platform.OS === "android" ? "Android" : "app",
  // Server-checked step-up: no CSPRNG on this runtime = no key (the server then refuses high-risk
  // commands when STEP_UP_REQUIRED=1, it never gets a weak key).
  stepUpKeys: { storage: secureStepUpKeyStorage, random: platformSecureRandom() },
  client: CLIENT_KIND,
});

setSessionTokenProvider({ getAccessToken: () => sessionStore.getState().getAccessToken() });

export function useSession<T>(selector: (s: SessionState) => T): T {
  return useStore(sessionStore, selector);
}
