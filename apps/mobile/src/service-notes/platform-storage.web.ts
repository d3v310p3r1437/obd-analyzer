// Web build of ./platform-storage.ts: service notes in localStorage (this browser profile only).
import type { SyncStorage } from "../garage-sync/garage-sync";

export const SERVICE_NOTES_KEY = "service-notes.v1";
const KEY = `obda.${SERVICE_NOTES_KEY}`;

function local(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const serviceNotesStorage: SyncStorage = {
  load: () => Promise.resolve(local()?.getItem(KEY) ?? null),
  save: (value) => {
    const store = local();
    if (!store) return Promise.resolve();
    try {
      store.setItem(KEY, value);
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error("storage full"));
    }
  },
};
