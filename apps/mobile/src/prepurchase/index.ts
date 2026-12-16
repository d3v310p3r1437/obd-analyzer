import { DiagnosticSession, runPrePurchaseCheck } from "@obda/core";
import { printToFileAsync } from "expo-print";
import { isAvailableAsync, shareAsync } from "expo-sharing";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { dtcKb } from "../dtc";
import { i18n } from "../i18n";
import type { Translate } from "../report/render-html";
import { garageStore } from "../store/garage";
import { createPrePurchaseStore, type PrePurchaseState } from "./prepurchase-store";

export const prePurchaseStore = createPrePurchaseStore({
  getRunner() {
    const { driver, phase, warning } = connectionStore.getState();
    // `connected` is only reached after the user confirmed ignition on (CLAUDE.md hard rule 4).
    if (!driver || phase !== "connected" || warning !== null) return null;
    const session = new DiagnosticSession(driver);
    return {
      // Hybrid battery reader and profile odometer sources come with verified profiles (P2-03).
      run: ({ signal, onProgress }) => runPrePurchaseCheck(session, { signal, onProgress }),
      readFreezeFrame: ({ signal }) => session.readFreezeFrame({ signal }),
    };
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
        dialogTitle: i18n.t("prepurchase.reportTitle"),
      });
    }
  },
});

// The result belongs to the connected vehicle: forget it when the adapter disconnects.
connectionStore.subscribe((s, prev) => {
  if (prev.phase === "connected" && s.phase !== "connected") prePurchaseStore.getState().reset();
});

export function usePrePurchase<T>(selector: (s: PrePurchaseState) => T): T {
  return useStore(prePurchaseStore, selector);
}
