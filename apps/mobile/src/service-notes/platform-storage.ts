// Where service notes are kept (./service-notes.ts): the app's SQLite database. The web build
// (./platform-storage.web.ts) uses localStorage.
import type { SyncStorage } from "../garage-sync/garage-sync";
import { createSqliteSyncStorage } from "../garage-sync/sqlite-storage";
import { database } from "../store/database";

export const SERVICE_NOTES_KEY = "service-notes.v1";

export const serviceNotesStorage: SyncStorage = createSqliteSyncStorage(database, SERVICE_NOTES_KEY);
