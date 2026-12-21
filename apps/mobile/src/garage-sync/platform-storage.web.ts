// Web build of ./platform-storage.ts: the saved garage in localStorage (this browser profile only; never
// sent anywhere except by the sync itself). Like the phone's copy it can hold the full VIN of cars read in
// this browser, which is never logged (CLAUDE.md rule 6).
import type { SyncStorage } from "./garage-sync";
import { GARAGE_KEY } from "./sqlite-storage";

const KEY = `obda.${GARAGE_KEY}`;

function local(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const garageStorage: SyncStorage = {
  load: () => Promise.resolve(local()?.getItem(KEY) ?? null),
  save: (value) => {
    local()?.setItem(KEY, value);
    return Promise.resolve();
  },
};
