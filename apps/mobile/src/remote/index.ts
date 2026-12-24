// App wiring of the remote-control screen (P4-05).

import { useStore } from "zustand";
import { createCommandsApi, createSmsKeyApi, createStepUpApi } from "../api/endpoints";
import { apiClient, sessionStore } from "../auth";
import { CLIENT_KIND } from "../platform/client-kind";
import { createRemoteStore, type RemoteState } from "./remote-store";
import { createServerStepUp } from "./server-step-up";
import { createSmsSigner } from "./sms";
import { expoSmsComposer } from "./sms-composer";
import { createSecureSmsStores } from "./sms-stores";
import { expoStepUp } from "./step-up-expo";

export { commandAvailability, type CommandAvailability, type CommandCode } from "./commands";
export { reasonKey, statusKey } from "./status";
export { SMS_COMMANDS, smsAllowed } from "./sms";
export { describeCurrent, type CurrentView } from "./view";
export type { RemoteState } from "./remote-store";

// K_user, SMS counters and device numbers are kept per signed-in user.
const smsStores = createSecureSmsStores(() => sessionStore.getState().userId);

export const remoteStore = createRemoteStore({
  api: createCommandsApi(apiClient),
  stepUp: expoStepUp,
  signer: createSmsSigner({ keys: smsStores.keys, counters: smsStores.counters }),
  keys: smsStores.keys,
  phones: smsStores.phones,
  composer: expoSmsComposer,
  // Server-checked step-up (used when the session enrolled a key at sign-in) and SMS key delivery.
  serverStepUp: createServerStepUp({
    api: createStepUpApi(apiClient),
    key: () => sessionStore.getState().stepUpKey(),
  }),
  smsKeys: createSmsKeyApi(apiClient),
  counters: smsStores.counters,
  webClient: CLIENT_KIND === "web",
});

// Another user's commands must never stay on screen after a sign-out.
sessionStore.subscribe((s, prev) => {
  if (prev.status === "signed_in" && s.status !== "signed_in") remoteStore.getState().clear();
});

export function useRemote<T>(selector: (s: RemoteState) => T): T {
  return useStore(remoteStore, selector);
}
