// The app's one SQLite database (expo-sqlite), opened on first use so start-up does not wait for it.

import { openDatabaseAsync, type SQLiteDatabase } from "expo-sqlite";

let db: Promise<SQLiteDatabase> | null = null;

export function database(): Promise<SQLiteDatabase> {
  return (db ??= openDatabaseAsync("obda.db"));
}
