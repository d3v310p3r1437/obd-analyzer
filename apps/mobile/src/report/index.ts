import { DiagnosticSession } from "@obda/core";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { dtcKb } from "../dtc";
import { i18n } from "../i18n";
import { htmlToPdf, sharePdf } from "../platform/files";
import { garageStore } from "../store/garage";
import { createReportStore, type ReportState } from "./report-store";
import type { Translate } from "./render-html";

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
  t: () => ((key, options) => i18n.t(key, options)) as Translate,
  getLanguage: () => i18n.language,
  print: (html) => htmlToPdf(html),
  share: (uri) => sharePdf(uri, i18n.t("report.title")),
});

export function useReport<T>(selector: (s: ReportState) => T): T {
  return useStore(reportStore, selector);
}
