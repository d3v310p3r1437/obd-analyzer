// App wiring of the "Төхөөрөмж (T2)" screens (P3-07).

import { useStore } from "zustand";
import { apiClient, sessionStore } from "../auth";
import { createTelematicsApi } from "../api/endpoints";
import { createDevicesStore, type DevicesState } from "./devices-store";

export { buildAlertRows, type AlertRow } from "./alerts";
export { formatClaimCodeInput } from "./claim-code";
export { buildDeviceDetail, summarizeDevice, vehicleLabel } from "./device-view";
export { ageOf } from "./time";
export type { ClaimError, ClaimForm, DevicesState } from "./devices-store";

export const devicesStore = createDevicesStore({ api: createTelematicsApi(apiClient) });

// Another user's devices must never stay on screen after a sign-out.
sessionStore.subscribe((s, prev) => {
  if (prev.status === "signed_in" && s.status !== "signed_in") devicesStore.getState().clear();
});

export function useDevices<T>(selector: (s: DevicesState) => T): T {
  return useStore(devicesStore, selector);
}
