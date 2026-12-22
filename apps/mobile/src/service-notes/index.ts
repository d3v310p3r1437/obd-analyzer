// App wiring of service notes: restored at start-up, synced after sign-in, a few seconds after each change
// and after each garage sync (a note waits for its vehicle). A vehicle removed from the garage takes its
// notes with it.

import { useStore } from "zustand";
import { createSyncApi } from "../api/endpoints";
import { BACKEND_CONFIGURED, apiClient, sessionStore } from "../auth";
import { garageSync } from "../garage-sync";
import { garageStore } from "../store/garage";
import { serviceNotesStorage } from "./platform-storage";
import { type ServiceNotesState, createServiceNotes } from "./service-notes";

export type { ServiceNote, ServiceNoteFieldError, ServiceNoteInput } from "./service-notes";
export { MAX_NOTES, MAX_TITLE } from "./service-notes";

export const SERVICE_NOTES_DEBOUNCE_MS = 3_000;

export const serviceNotes = createServiceNotes({
  api: createSyncApi(apiClient),
  storage: serviceNotesStorage,
  userId: () => {
    const s = sessionStore.getState();
    return BACKEND_CONFIGURED && s.status === "signed_in" ? s.userId : null;
  },
  vehicleOnServer: (vehicleId) => {
    const g = garageSync.getState();
    return (
      g.lastSyncedAt !== null &&
      !g.pendingIds.includes(vehicleId) &&
      garageStore.getState().vehicles.some((v) => v.id === vehicleId)
    );
  },
});

let timer: ReturnType<typeof setTimeout> | null = null;
function scheduleSync(delayMs = SERVICE_NOTES_DEBOUNCE_MS) {
  if (!BACKEND_CONFIGURED) return;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void serviceNotes.getState().sync();
  }, delayMs);
}

void serviceNotes.getState().hydrate();

// On note changes (also the sync's own: the next sync then finds nothing new). A sync that only finds notes
// waiting for their vehicle changes no note, so it does not start another one.
serviceNotes.subscribe((s, prev) => {
  if (s.notes !== prev.notes && s.hydrated && prev.hydrated) scheduleSync();
});
sessionStore.subscribe((s, prev) => {
  if (s.status !== prev.status) scheduleSync(0);
});
garageSync.subscribe((s, prev) => {
  if (s.lastSyncedAt !== prev.lastSyncedAt) scheduleSync(0);
});
garageStore.subscribe((s, prev) => {
  if (s.vehicles === prev.vehicles) return;
  const ids = new Set(s.vehicles.map((v) => v.id));
  for (const v of prev.vehicles) if (!ids.has(v.id)) void serviceNotes.getState().removeForVehicle(v.id);
});

export function useServiceNotes<T>(selector: (s: ServiceNotesState) => T): T {
  return useStore(serviceNotes, selector);
}
