// Browsing recorded live-data sessions (engineer mode, P2-09): list, load for replay/CSV, delete.
// Rows come from the device database but are still validated (zod) before use.

import { z } from "zod";
import type { RecordedSample } from "./live-store";
import { RECORDINGS_SCHEMA, type SqlExecutor } from "./sqlite-recorder";

export interface SqlQueryExecutor extends SqlExecutor {
  getAllAsync<T>(sql: string, params: (string | number | null)[]): Promise<T[]>;
}

export interface RecordingSummary {
  id: number;
  /** Garage vehicle id; recordings never store the VIN. */
  vehicleId: string | null;
  startedAt: number;
  /** Null while recording (or when the app stopped before the recording was closed). */
  endedAt: number | null;
  hz: number;
  pids: number[];
  sampleCount: number;
}

export interface RecordingLibrary {
  list(): Promise<RecordingSummary[]>;
  load(id: number): Promise<{ summary: RecordingSummary; samples: RecordedSample[] } | null>;
  remove(id: number): Promise<void>;
}

/** Newest recordings shown in the list. */
export const MAX_LISTED = 200;
/** Upper bound of samples loaded for replay/CSV (≈ 1 hour of 8 PIDs at 10 Hz). */
export const MAX_LOADED_SAMPLES = 300_000;

const RecordingRow = z.object({
  id: z.number().int(),
  vehicle_id: z.string().nullable(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
  hz: z.number(),
  pids: z.string(),
  sample_count: z.number().int().nonnegative(),
});

const PidList = z.array(z.number().int().min(0).max(255));

const SampleRow = z.object({
  t: z.number(),
  ecu: z.string(),
  pid: z.number().int(),
  field: z.string(),
  value: z.number(),
});

const SUMMARY_SQL = `SELECT r.id, r.vehicle_id, r.started_at, r.ended_at, r.hz, r.pids, COUNT(s.t) AS sample_count
FROM recordings r LEFT JOIN samples s ON s.recording_id = r.id`;

function toSummary(row: unknown): RecordingSummary | null {
  const r = RecordingRow.safeParse(row);
  if (!r.success) return null;
  let pids: unknown;
  try {
    pids = JSON.parse(r.data.pids);
  } catch {
    return null;
  }
  const p = PidList.safeParse(pids);
  if (!p.success) return null;
  return {
    id: r.data.id,
    vehicleId: r.data.vehicle_id,
    startedAt: r.data.started_at,
    endedAt: r.data.ended_at,
    hz: r.data.hz,
    pids: p.data,
    sampleCount: r.data.sample_count,
  };
}

export function createSqliteLibrary(db: SqlQueryExecutor): RecordingLibrary {
  let ready: Promise<void> | null = null;
  const ensureSchema = () => (ready ??= db.execAsync(RECORDINGS_SCHEMA));

  return {
    async list() {
      await ensureSchema();
      const rows = await db.getAllAsync<unknown>(
        `${SUMMARY_SQL} GROUP BY r.id ORDER BY r.started_at DESC LIMIT ?`,
        [MAX_LISTED],
      );
      return rows.flatMap((row) => toSummary(row) ?? []);
    },
    async load(id) {
      await ensureSchema();
      const [row] = await db.getAllAsync<unknown>(`${SUMMARY_SQL} WHERE r.id = ? GROUP BY r.id`, [id]);
      const summary = row === undefined ? null : toSummary(row);
      if (!summary) return null;
      const rows = await db.getAllAsync<unknown>(
        "SELECT t, ecu, pid, field, value FROM samples WHERE recording_id = ? ORDER BY t LIMIT ?",
        [id, MAX_LOADED_SAMPLES],
      );
      const samples = rows.flatMap((r) => {
        const parsed = SampleRow.safeParse(r);
        return parsed.success ? [parsed.data] : [];
      });
      return { summary, samples };
    },
    async remove(id) {
      await ensureSchema();
      // Foreign keys are off by default in SQLite, so ON DELETE CASCADE is not relied upon.
      await db.withTransactionAsync(async () => {
        await db.runAsync("DELETE FROM samples WHERE recording_id = ?", [id]);
        await db.runAsync("DELETE FROM recordings WHERE id = ?", [id]);
      });
    },
  };
}
