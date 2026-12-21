// Live-data recordings in IndexedDB: the web counterpart of the SQLite recorder/library (expo-sqlite's
// web build needs cross-origin isolation headers that a plain static/PWA host does not send).
// Same rules as on the phone: stores the garage vehicle id, never the VIN (CLAUDE.md rule 6), and rows
// read back are validated before use.

import { z } from "zod";
import type { RecordedSample, Recorder } from "./live-store";
import {
  MAX_LISTED,
  MAX_LOADED_SAMPLES,
  type RecordingLibrary,
  type RecordingSummary,
} from "./sqlite-library";

const DB_NAME = "obda";
const DB_VERSION = 1;

const RecordingRecord = z.object({
  id: z.number().int(),
  vehicleId: z.string().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  hz: z.number(),
  pids: z.array(z.number().int().min(0).max(255)),
});
type RecordingRecord = z.infer<typeof RecordingRecord>;

const SampleRecord = z.object({
  recordingId: z.number().int(),
  t: z.number(),
  ecu: z.string(),
  pid: z.number().int(),
  field: z.string(),
  value: z.number(),
});

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function openRecordingsDb(factory: IDBFactory): Promise<IDBDatabase> {
  const open = factory.open(DB_NAME, DB_VERSION);
  open.onupgradeneeded = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains("recordings"))
      db.createObjectStore("recordings", { keyPath: "id", autoIncrement: true });
    if (!db.objectStoreNames.contains("samples")) {
      const samples = db.createObjectStore("samples", { autoIncrement: true });
      samples.createIndex("byRecording", ["recordingId", "t"]);
    }
  };
  return req(open);
}

const byRecording = (id: number) => IDBKeyRange.bound([id, -Infinity], [id, Infinity]);

export function createIdbRecorder(db: () => Promise<IDBDatabase>): Recorder {
  return {
    async start({ vehicleId, pids, hz, startedAt }) {
      const tx = (await db()).transaction("recordings", "readwrite");
      const id = await req(
        tx.objectStore("recordings").add({ vehicleId, startedAt, endedAt: null, hz, pids }),
      );
      await done(tx);
      return Number(id);
    },
    async append(recordingId, samples: RecordedSample[]) {
      const tx = (await db()).transaction("samples", "readwrite");
      const store = tx.objectStore("samples");
      for (const s of samples)
        store.add({ recordingId, t: s.t, ecu: s.ecu, pid: s.pid, field: s.field, value: s.value });
      await done(tx);
    },
    async stop(recordingId, endedAt) {
      const tx = (await db()).transaction("recordings", "readwrite");
      const store = tx.objectStore("recordings");
      const parsed = RecordingRecord.safeParse(await req(store.get(recordingId)));
      if (parsed.success) store.put({ ...parsed.data, endedAt });
      await done(tx);
    },
  };
}

export function createIdbLibrary(db: () => Promise<IDBDatabase>): RecordingLibrary {
  const summary = async (d: IDBDatabase, r: RecordingRecord): Promise<RecordingSummary> => {
    const count = await req(
      d.transaction("samples").objectStore("samples").index("byRecording").count(byRecording(r.id)),
    );
    return { ...r, sampleCount: count };
  };
  return {
    async list() {
      const d = await db();
      const rows = await req(d.transaction("recordings").objectStore("recordings").getAll());
      const recs = rows
        .flatMap((row) => {
          const p = RecordingRecord.safeParse(row);
          return p.success ? [p.data] : [];
        })
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, MAX_LISTED);
      return Promise.all(recs.map((r) => summary(d, r)));
    },
    async load(id) {
      const d = await db();
      const p = RecordingRecord.safeParse(
        await req(d.transaction("recordings").objectStore("recordings").get(id)),
      );
      if (!p.success) return null;
      const rows = await req(
        d
          .transaction("samples")
          .objectStore("samples")
          .index("byRecording")
          .getAll(byRecording(id), MAX_LOADED_SAMPLES),
      );
      const samples = rows.flatMap((row) => {
        const s = SampleRecord.safeParse(row);
        if (!s.success) return [];
        const { recordingId: _r, ...sample } = s.data;
        return [sample];
      });
      return { summary: await summary(d, p.data), samples };
    },
    async remove(id) {
      const d = await db();
      const tx = d.transaction(["recordings", "samples"], "readwrite");
      const keys = await req(tx.objectStore("samples").index("byRecording").getAllKeys(byRecording(id)));
      for (const k of keys) tx.objectStore("samples").delete(k);
      tx.objectStore("recordings").delete(id);
      await done(tx);
    },
  };
}
