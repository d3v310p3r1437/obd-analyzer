// App wiring of the garage sync: the saved garage is restored at start-up, every garage change is saved on
// the phone, and a sync runs after sign-in and a few seconds after each local change (when a backend is
// configured and someone is signed in). Offline, changes simply wait for the next sync.

import { useStore } from "zustand";
import { BACKEND_CONFIGURED, apiClient, sessionStore } from "../auth";
import { createSyncApi } from "../api/endpoints";
import { database } from "../store/database";
import { garageStore } from "../store/garage";
import { type GarageSyncState, createGarageSync } from "./garage-sync";
import { createSqliteSyncStorage } from "./sqlite-storage";

export type { GarageSyncState, SyncStatus } from "./garage-sync";
export type { SyncNotice, SyncNoticeCode } from "./model";
export { shareableVin } from "./model";

/** Wait after a local change before syncing, so a burst of edits goes out in one push. */
export const SYNC_DEBOUNCE_MS = 3_000;

export const garageSync = createGarageSync({
  api: createSyncApi(apiClient),
  garage: garageStore,
  storage: createSqliteSyncStorage(database),
  userId: () => {
    const s = sessionStore.getState();
    return BACKEND_CONFIGURED && s.status === "signed_in" ? s.userId : null;
  },
});

let timer: ReturnType<typeof setTimeout> | null = null;
function scheduleSync(delayMs = SYNC_DEBOUNCE_MS) {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void garageSync.getState().sync();
  }, delayMs);
}

void garageSync.getState().hydrate();

garageStore.subscribe((s, prev) => {
  if (s.vehicles === prev.vehicles) return;
  void garageSync.getState().persist();
  // Also after the sync's own changes: the next sync then finds nothing new and stops there.
  scheduleSync();
});

sessionStore.subscribe((s, prev) => {
  if (s.status !== prev.status) scheduleSync(0);
});

export function useGarageSync<T>(selector: (s: GarageSyncState) => T): T {
  return useStore(garageSync, selector);
}
