import type { RecordedSample, Recorder } from "./live-store";

/** The subset of expo-sqlite's SQLiteDatabase used here (keeps the recorder unit-testable). */
export interface SqlExecutor {
  execAsync(sql: string): Promise<void>;
  runAsync(
    sql: string,
    params: (string | number | null)[],
  ): Promise<{ lastInsertRowId: number; changes: number }>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

/** Idempotent schema of the live-data recordings (shared with the recording library). */
export const RECORDINGS_SCHEMA = `
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  hz REAL NOT NULL,
  pids TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS samples (
  recording_id INTEGER NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  t INTEGER NOT NULL,
  ecu TEXT NOT NULL,
  pid INTEGER NOT NULL,
  field TEXT NOT NULL,
  value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS samples_by_recording ON samples (recording_id, t);
`;

/** Live-data recordings in SQLite. Stores the garage vehicle id, never the VIN (CLAUDE.md rule 6). */
export function createSqliteRecorder(db: SqlExecutor): Recorder {
  let ready: Promise<void> | null = null;
  const ensureSchema = () => (ready ??= db.execAsync(RECORDINGS_SCHEMA));

  return {
    async start({ vehicleId, pids, hz, startedAt }) {
      await ensureSchema();
      const r = await db.runAsync(
        "INSERT INTO recordings (vehicle_id, started_at, hz, pids) VALUES (?, ?, ?, ?)",
        [vehicleId, startedAt, hz, JSON.stringify(pids)],
      );
      return r.lastInsertRowId;
    },
    async append(recordingId, samples: RecordedSample[]) {
      await db.withTransactionAsync(async () => {
        for (const s of samples) {
          await db.runAsync(
            "INSERT INTO samples (recording_id, t, ecu, pid, field, value) VALUES (?, ?, ?, ?, ?, ?)",
            [recordingId, s.t, s.ecu, s.pid, s.field, s.value],
          );
        }
      });
    },
    async stop(recordingId, endedAt) {
      await db.runAsync("UPDATE recordings SET ended_at = ? WHERE id = ?", [endedAt, recordingId]);
    },
  };
}
