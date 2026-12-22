// Web build of ./platform-storage.ts: the saved reports in localStorage (this browser profile only). Like
// the phone's copy it can hold the full VIN of cars read in this browser, which is never logged.
import type { SyncStorage } from "../garage-sync/garage-sync";

export const REPORTS_KEY = "reports.v1";
const KEY = `obda.${REPORTS_KEY}`;

function local(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const reportStorage: SyncStorage = {
  load: () => Promise.resolve(local()?.getItem(KEY) ?? null),
  save: (value) => {
    const store = local();
    if (!store) return Promise.resolve();
    try {
      store.setItem(KEY, value);
      return Promise.resolve();
    } catch (err) {
      // Full browser storage: the caller keeps the list in memory.
      return Promise.reject(err instanceof Error ? err : new Error("storage full"));
    }
  },
};
