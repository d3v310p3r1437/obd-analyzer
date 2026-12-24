// App wiring of the "Төхөөрөмж (T2)" screens (P3-07).

import { useStore } from "zustand";
import { apiClient, sessionStore } from "../auth";
import { createStepUpApi, createTelematicsApi } from "../api/endpoints";
import { createServerStepUp } from "../remote/server-step-up";
import { expoStepUp } from "../remote/step-up-expo";
import { createDevicesStore, type DevicesState } from "./devices-store";
import { createHistoryStore, type HistoryState } from "./history";

export { buildAlertRows, type AlertRow } from "./alerts";
export { formatClaimCodeInput } from "./claim-code";
export { buildDeviceDetail, summarizeDevice, vehicleLabel } from "./device-view";
export { ageOf } from "./time";
export type { ClaimError, ClaimForm, DevicesState } from "./devices-store";
export {
  TRIPS_PAGE,
  buildHistoryView,
  downsample,
  sketchPoints,
  type HistoryState,
  type HistoryView,
  type Trip,
} from "./history";

const telematicsApi = createTelematicsApi(apiClient);
export const devicesStore = createDevicesStore({
  api: telematicsApi,
  stepUp: {
    stepUp: expoStepUp,
    serverStepUp: createServerStepUp({
      api: createStepUpApi(apiClient),
      key: () => sessionStore.getState().stepUpKey(),
    }),
  },
});
/** Voltage history and trips of the device whose history screen is open. */
export const historyStore = createHistoryStore({ api: telematicsApi });

// Another user's devices must never stay on screen after a sign-out.
sessionStore.subscribe((s, prev) => {
  if (prev.status === "signed_in" && s.status !== "signed_in") {
    devicesStore.getState().clear();
    historyStore.getState().clear();
  }
});

export function useDevices<T>(selector: (s: DevicesState) => T): T {
  return useStore(devicesStore, selector);
}

export function useHistory<T>(selector: (s: HistoryState) => T): T {
  return useStore(historyStore, selector);
}
