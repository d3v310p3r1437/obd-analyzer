// Web build of ./index.ts: recordings go to IndexedDB instead of SQLite (see ./idb-recordings.ts).
import { DiagnosticSession } from "@obda/core";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { createIdbLibrary, createIdbRecorder, openRecordingsDb } from "./idb-recordings";
import { createLiveStore, type LiveState } from "./live-store";
import type { RecordingLibrary } from "./sqlite-library";

let db: Promise<IDBDatabase> | null = null;
const database = () => (db ??= openRecordingsDb(indexedDB));

/** Recorded sessions for the engineer-mode list, replay and CSV export (P2-09). */
export const recordingLibrary: RecordingLibrary = createIdbLibrary(database);

export const liveStore = createLiveStore({
  getStreamer() {
    const driver = connectionStore.getState().driver;
    return driver && connectionStore.getState().phase === "connected" ? new DiagnosticSession(driver) : null;
  },
  recorder: createIdbRecorder(database),
  getVehicleId: () => connectionStore.getState().vehicleId,
});

connectionStore.subscribe((s, prev) => {
  if (prev.phase === "connected" && s.phase !== "connected")
    void liveStore
      .getState()
      .stop()
      .then(() => liveStore.getState().reset());
});

export function useLive<T>(selector: (s: LiveState) => T): T {
  return useStore(liveStore, selector);
}
