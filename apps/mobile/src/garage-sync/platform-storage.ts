// Where the saved garage lives on this platform. Native: the app's SQLite database (./sqlite-storage.ts).
// The web build (./platform-storage.web.ts) uses localStorage.
import { database } from "../store/database";
import type { SyncStorage } from "./garage-sync";
import { createSqliteSyncStorage } from "./sqlite-storage";

export const garageStorage: SyncStorage = createSqliteSyncStorage(database);
