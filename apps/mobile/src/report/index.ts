import { DiagnosticSession } from "@obda/core";
import { printToFileAsync } from "expo-print";
import { isAvailableAsync, shareAsync } from "expo-sharing";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { dtcKb } from "../dtc";
import { i18n } from "../i18n";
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
  async print(html) {
    const { uri } = await printToFileAsync({ html });
    return uri;
  },
  async share(uri) {
    if (await isAvailableAsync()) {
      await shareAsync(uri, {
        mimeType: "application/pdf",
        UTI: "com.adobe.pdf",
        dialogTitle: i18n.t("report.title"),
      });
    }
  },
});

export function useReport<T>(selector: (s: ReportState) => T): T {
  return useStore(reportStore, selector);
}
