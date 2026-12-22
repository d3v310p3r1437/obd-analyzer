// Where the reports made on this phone are kept (./history.ts): the app's SQLite database. The web build
// (./platform-storage.web.ts) uses localStorage.
import { createSqliteSyncStorage } from "../garage-sync/sqlite-storage";
import type { SyncStorage } from "../garage-sync/garage-sync";
import { database } from "../store/database";

export const REPORTS_KEY = "reports.v1";

export const REPORT_SYNC_KEY = "reports-sync.v1";

export const reportStorage: SyncStorage = createSqliteSyncStorage(database, REPORTS_KEY);
/** The report sync's own state (./report-sync.ts): cursor, server versions, the bound account. */
export const reportSyncStorage: SyncStorage = createSqliteSyncStorage(database, REPORT_SYNC_KEY);
