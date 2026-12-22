import { DiagnosticSession } from "@obda/core";
import { useStore } from "zustand";
import { createSyncApi } from "../api/endpoints";
import { BACKEND_CONFIGURED, apiClient, sessionStore } from "../auth";
import { connectionStore } from "../connection";
import { dtcKb } from "../dtc";
import { i18n } from "../i18n";
import { htmlToPdf, sharePdf } from "../platform/files";
import { garageSync } from "../garage-sync";
import { garageStore } from "../store/garage";
import { settingsStore } from "../store/settings";
import { createReportHistory, type ReportHistoryState } from "./history";
import { reportStorage, reportSyncStorage } from "./platform-storage";
import { renderReportHtml, type Translate } from "./render-html";
import { createReportStore, type ReportState } from "./report-store";
import { type ReportSyncState, type VehicleOnServer, createReportSync } from "./report-sync";

export type { SavedReport } from "./history";

const translate = () => ((key, options) => i18n.t(key, options)) as Translate;

/** Reports made on this phone, kept so they can be shared again (./history.ts). */
export const reportHistory = createReportHistory({
  storage: reportStorage,
  print: (model, { includeFullVin }) =>
    htmlToPdf(renderReportHtml(model, { t: translate(), lang: i18n.language, includeFullVin })),
  share: (uri) => sharePdf(uri, i18n.t("report.title")),
});
void reportHistory.getState().hydrate();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A report's garage vehicle on the server: it waits until the garage sync has pushed the vehicle. */
function vehicleFor(localId: string | null): VehicleOnServer {
  if (localId === null || !UUID.test(localId)) return { ready: true, id: null };
  if (!garageStore.getState().vehicles.some((v) => v.id === localId)) return { ready: true, id: null };
  const g = garageSync.getState();
  if (g.lastSyncedAt === null || g.pendingIds.includes(localId)) return { ready: false };
  return { ready: true, id: localId };
}

/** Reports kept in the signed-in account too (./report-sync.ts); the user can turn it off in My reports. */
export const reportSync = createReportSync({
  api: createSyncApi(apiClient),
  history: reportHistory,
  storage: reportSyncStorage,
  userId: () => {
    const s = sessionStore.getState();
    return BACKEND_CONFIGURED && s.status === "signed_in" ? s.userId : null;
  },
  enabled: () => settingsStore.getState().reportSync,
  vehicleFor,
});

/** Wait after a change before syncing, so a burst goes out in one push. */
export const REPORT_SYNC_DEBOUNCE_MS = 3_000;
let timer: ReturnType<typeof setTimeout> | null = null;
function scheduleReportSync(delayMs = REPORT_SYNC_DEBOUNCE_MS) {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void reportSync.getState().sync();
  }, delayMs);
}
reportHistory.subscribe((s, prev) => {
  if (s.reports !== prev.reports || s.deletedIds !== prev.deletedIds) scheduleReportSync();
});
sessionStore.subscribe((s, prev) => {
  if (s.status !== prev.status) scheduleReportSync(0);
});
settingsStore.subscribe((s, prev) => {
  if (s.reportSync !== prev.reportSync) scheduleReportSync(0);
});
// Reports wait for their vehicle: try again once a garage sync has finished.
garageSync.subscribe((s, prev) => {
  if (s.lastSyncedAt !== prev.lastSyncedAt) scheduleReportSync(0);
});

/** Saves a new report with the garage vehicle that was connected when it was read. */
export const saveReport = (model: Parameters<ReportHistoryState["add"]>[0]) =>
  reportHistory.getState().add(model, connectionStore.getState().vehicleId);

export const reportStore = createReportStore({
  getScanner() {
    const { driver, phase, warning } = connectionStore.getState();
    return driver && phase === "connected" && warning === null ? new DiagnosticSession(driver) : null;
  },
  kb: dtcKb,
  getVehicleName() {
    const id = connectionStore.getState().vehicleId;
    return garageStore.getState().vehicles.find((v) => v.id === id)?.name ?? null;
  },
  getAdapter() {
    const a = connectionStore.getState().adapter;
    return a ? `${a.chip} ${a.version}${a.stn ? ` (${a.stn})` : ""}` : null;
  },
  t: translate,
  getLanguage: () => i18n.language,
  print: (html) => htmlToPdf(html),
  share: (uri) => sharePdf(uri, i18n.t("report.title")),
  save: saveReport,
});

export function useReport<T>(selector: (s: ReportState) => T): T {
  return useStore(reportStore, selector);
}

export function useReportHistory<T>(selector: (s: ReportHistoryState) => T): T {
  return useStore(reportHistory, selector);
}

export function useReportSync<T>(selector: (s: ReportSyncState) => T): T {
  return useStore(reportSync, selector);
}
