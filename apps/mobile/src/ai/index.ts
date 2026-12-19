// App wiring of the AI diagnosis assistant (P2-08, PLAN §6.4/§6.5 "Код дэлгэрэнгүй/AI").
import kbData from "@obda/dtc-kb/data";
import { useStore } from "zustand";
import { API_URL } from "../config";
import { connectionStore } from "../connection";
import { dtcStore } from "../dtc";
import { i18n } from "../i18n";
import { liveStore } from "../live";
import { createAiStore, type AiState } from "./ai-store";
import {
  createDiagnosisRunner,
  createOfflineClient,
  noSessionTokenProvider,
  selectRemoteClient,
  type SessionTokenProvider,
} from "./clients";

export { buildDiagnosisView, APP_DISCLAIMER_KEY, type DiagnosisView } from "./view-model";

/** Installed by the sign-in flow (src/auth/index.ts); null tokens until the user signs in. */
let tokenProvider: SessionTokenProvider = noSessionTokenProvider;

export function setSessionTokenProvider(provider: SessionTokenProvider): void {
  tokenProvider = provider;
}

const remote = selectRemoteClient({
  apiUrl: API_URL,
  tokens: { getAccessToken: () => tokenProvider.getAccessToken() },
  fetch: (url, init) => fetch(url, init),
});

/** Whether this build may ask the backend at all (EXPO_PUBLIC_API_URL set and valid). */
export const REMOTE_CONFIGURED = remote !== null;

export const aiStore = createAiStore({
  runner: createDiagnosisRunner({
    offline: createOfflineClient({ entries: kbData.entries, version: kbData.version }),
    remote,
  }),
  getContext() {
    const dtc = dtcStore.getState();
    return {
      readCodes: dtc.sections.flatMap((s) =>
        s.ecus.flatMap((e) => e.items.map((i) => ({ code: i.code, kind: s.kind }))),
      ),
      freezeFrames: dtc.freezeFrames,
      liveSamples: Object.values(liveStore.getState().latest),
      // Make/model/year come with verified vehicle profiles (P2-03); the VIN is never sent.
      vehicle: null,
    };
  },
  getLocale: () => (i18n.language === "en" ? "en" : "mn"),
});

// The answer belongs to the connected vehicle: forget it when the adapter disconnects.
connectionStore.subscribe((s, prev) => {
  if (prev.phase === "connected" && s.phase !== "connected") aiStore.getState().reset();
});

export function useAi<T>(selector: (s: AiState) => T): T {
  return useStore(aiStore, selector);
}
