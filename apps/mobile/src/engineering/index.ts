import { File, Paths } from "expo-file-system";
import { isAvailableAsync, shareAsync } from "expo-sharing";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { dtcStore } from "../dtc";
import { i18n } from "../i18n";
import { liveStore, recordingLibrary } from "../live";
import { garageStore } from "../store/garage";
import { settingsStore } from "../store/settings";
import { createEngineeringStore, type EngineeringState } from "./engineering-store";
import { pidName, pidUnit } from "./pid-info";
import type { ShareInput } from "./share-payload";

/** Values put into the QR snapshot (the first numeric field of each live PID). */
const MAX_QR_VALUES = 8;

function shareInput(): ShareInput {
  const { protocol, vehicleId } = connectionStore.getState();
  const vehicle = garageStore.getState().vehicles.find((v) => v.id === vehicleId);
  const dtcs = dtcStore
    .getState()
    .sections.flatMap((section) =>
      section.ecus.flatMap((group) =>
        group.items.map((item) => ({ code: item.code, kind: section.kind, ecu: group.ecu })),
      ),
    );
  const values = Object.values(liveStore.getState().latest)
    .flatMap((sample) => {
      const field = sample.pid.fields.find((f) => typeof f.value === "number");
      return field && typeof field.value === "number"
        ? [{ pid: sample.pid.pid, field: field.key, value: field.value, unit: field.unit }]
        : [];
    })
    .slice(0, MAX_QR_VALUES);
  return {
    at: Date.now(),
    // Only the last 6 characters end up in the payload (share-payload.ts).
    vin: vehicle?.vin ?? null,
    protocol: protocol?.name ?? null,
    dtcs,
    values,
  };
}

export const engineeringStore = createEngineeringStore({
  isEnabled: () => settingsStore.getState().engineerMode,
  library: recordingLibrary,
  unitOf: pidUnit,
  describe: (pid, field) => ({ name: pidName(pid, i18n.language), unit: pidUnit(pid, field) }),
  async shareCsv(fileName, csv) {
    if (!(await isAvailableAsync())) throw new Error("sharing is not available");
    const file = new File(Paths.cache, fileName);
    file.create({ overwrite: true });
    file.write(csv);
    await shareAsync(file.uri, {
      mimeType: "text/csv",
      UTI: "public.comma-separated-values-text",
      dialogTitle: i18n.t("engineering.exportCsv"),
    });
  },
  getLiveSeries: () => liveStore.getState().series,
  getActiveRecordingId: () => liveStore.getState().recordingId,
  getShareInput: shareInput,
});

settingsStore.subscribe((s, prev) => {
  if (s.engineerMode !== prev.engineerMode) engineeringStore.getState().onEngineerModeChanged(s.engineerMode);
});

export function useEngineering<T>(selector: (s: EngineeringState) => T): T {
  return useStore(engineeringStore, selector);
}
