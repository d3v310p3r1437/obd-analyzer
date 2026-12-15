import { DiagnosticSession } from "@obda/core";
import { openDatabaseAsync, type SQLiteDatabase } from "expo-sqlite";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { createLiveStore, type LiveState, type Recorder } from "./live-store";
import { createSqliteLibrary, type RecordingLibrary } from "./sqlite-library";
import { createSqliteRecorder } from "./sqlite-recorder";

let db: Promise<SQLiteDatabase> | null = null;
const database = () => (db ??= openDatabaseAsync("obda.db"));

/** Opens the database on first use so app start-up does not wait for SQLite. */
const recorder: Recorder = {
  async start(meta) {
    return createSqliteRecorder(await database()).start(meta);
  },
  async append(id, samples) {
    return createSqliteRecorder(await database()).append(id, samples);
  },
  async stop(id, endedAt) {
    return createSqliteRecorder(await database()).stop(id, endedAt);
  },
};

/** Recorded sessions for the engineer-mode list, replay and CSV export (P2-09). */
export const recordingLibrary: RecordingLibrary = {
  async list() {
    return createSqliteLibrary(await database()).list();
  },
  async load(id) {
    return createSqliteLibrary(await database()).load(id);
  },
  async remove(id) {
    return createSqliteLibrary(await database()).remove(id);
  },
};

export const liveStore = createLiveStore({
  getStreamer() {
    const driver = connectionStore.getState().driver;
    return driver && connectionStore.getState().phase === "connected" ? new DiagnosticSession(driver) : null;
  },
  recorder,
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
