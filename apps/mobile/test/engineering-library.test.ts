import { describe, expect, it } from "vitest";
import { createSqliteLibrary, type SqlQueryExecutor } from "../src/live/sqlite-library";

function fakeDb(rows: { recordings: Record<string, unknown>[]; samples: Record<string, unknown>[] }) {
  const statements: { sql: string; params: unknown[] }[] = [];
  let inTransaction = false;
  const transactional: string[] = [];
  const db: SqlQueryExecutor = {
    execAsync: async (sql) => void statements.push({ sql, params: [] }),
    runAsync: async (sql, params) => {
      statements.push({ sql, params });
      if (inTransaction) transactional.push(sql);
      return { lastInsertRowId: 0, changes: 1 };
    },
    withTransactionAsync: async (task) => {
      inTransaction = true;
      try {
        await task();
      } finally {
        inTransaction = false;
      }
    },
    async getAllAsync<T>(sql: string, params: (string | number | null)[]): Promise<T[]> {
      statements.push({ sql, params });
      if (sql.includes("FROM samples")) return rows.samples as T[];
      if (sql.includes("WHERE r.id = ?")) return rows.recordings.filter((r) => r.id === params[0]) as T[];
      return rows.recordings as T[];
    },
  };
  return { db, statements, transactional };
}

const rec = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  vehicle_id: "veh_1",
  started_at: 1000 * id,
  ended_at: 1000 * id + 500,
  hz: 5,
  pids: "[12,13]",
  sample_count: 10,
  ...over,
});

describe("sqlite recording library", () => {
  it("lists recordings (newest first), ensures the schema and skips malformed rows", async () => {
    const { db, statements } = fakeDb({
      recordings: [rec(2), rec(1, { ended_at: null }), rec(3, { pids: "not json" }), { id: "x" }],
      samples: [],
    });
    const list = await createSqliteLibrary(db).list();
    expect(statements[0]?.sql).toMatch(/CREATE TABLE IF NOT EXISTS recordings/);
    expect(statements.find((s) => s.sql.includes("ORDER BY r.started_at DESC"))).toBeDefined();
    expect(list).toEqual([
      { id: 2, vehicleId: "veh_1", startedAt: 2000, endedAt: 2500, hz: 5, pids: [12, 13], sampleCount: 10 },
      { id: 1, vehicleId: "veh_1", startedAt: 1000, endedAt: null, hz: 5, pids: [12, 13], sampleCount: 10 },
    ]);
  });

  it("loads one recording with its samples in time order", async () => {
    const { db, statements } = fakeDb({
      recordings: [rec(1)],
      samples: [
        { t: 1001, ecu: "7E8", pid: 12, field: "value", value: 700 },
        { t: 1002, ecu: "7E8", pid: 13, field: "value", value: 50 },
        { t: "bad", ecu: "7E8", pid: 13, field: "value", value: 50 },
      ],
    });
    const lib = createSqliteLibrary(db);
    const loaded = await lib.load(1);
    expect(loaded?.summary.id).toBe(1);
    expect(loaded?.samples).toEqual([
      { t: 1001, ecu: "7E8", pid: 12, field: "value", value: 700 },
      { t: 1002, ecu: "7E8", pid: 13, field: "value", value: 50 },
    ]);
    const q = statements.find((s) => s.sql.includes("FROM samples"));
    expect(q?.sql).toMatch(/WHERE recording_id = \? ORDER BY t/);
    expect(q?.params[0]).toBe(1);
    expect(await lib.load(42)).toBeNull();
  });

  it("deletes the samples and the recording in one transaction", async () => {
    const { db, transactional } = fakeDb({ recordings: [], samples: [] });
    await createSqliteLibrary(db).remove(7);
    expect(transactional).toEqual([
      "DELETE FROM samples WHERE recording_id = ?",
      "DELETE FROM recordings WHERE id = ?",
    ]);
  });
});
