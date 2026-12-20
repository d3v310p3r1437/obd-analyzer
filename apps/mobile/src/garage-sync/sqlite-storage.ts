// SyncStorage in the app's SQLite database: one row in a small key-value table. The saved garage holds the
// full VIN of vehicles read on this phone; it stays on the device (CLAUDE.md rule 6) and is never logged.

import type { SqlQueryExecutor } from "../live/sqlite-library";
import type { SyncStorage } from "./garage-sync";

export const KV_SCHEMA = "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
export const GARAGE_KEY = "garage.v1";

export function createSqliteSyncStorage(db: () => Promise<SqlQueryExecutor>, key = GARAGE_KEY): SyncStorage {
  let ready: Promise<SqlQueryExecutor> | null = null;
  const open = () =>
    (ready ??= (async () => {
      const conn = await db();
      await conn.execAsync(KV_SCHEMA);
      return conn;
    })());

  return {
    async load() {
      const rows = await (
        await open()
      ).getAllAsync<{ value: unknown }>("SELECT value FROM kv WHERE key = ?", [key]);
      const value = rows[0]?.value;
      return typeof value === "string" ? value : null;
    },
    async save(value) {
      await (
        await open()
      ).runAsync(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
      );
    },
  };
}

/** For tests and builds without SQLite. */
export function createMemorySyncStorage(
  initial: string | null = null,
): SyncStorage & { value: string | null } {
  const storage = {
    value: initial,
    load: () => Promise.resolve(storage.value),
    save: (value: string) => {
      storage.value = value;
      return Promise.resolve();
    },
  };
  return storage;
}
