import { DiagnosticSession } from "@obda/core";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { dtcKb } from "../dtc";
import { i18n } from "../i18n";
import { htmlToPdf, sharePdf } from "../platform/files";
import { garageStore } from "../store/garage";
import { createReportHistory, type ReportHistoryState } from "./history";
import { reportStorage } from "./platform-storage";
import { renderReportHtml, type Translate } from "./render-html";
import { createReportStore, type ReportState } from "./report-store";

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
