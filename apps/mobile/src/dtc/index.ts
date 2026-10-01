import { DiagnosticSession } from "@obda/core";
import { createKb } from "@obda/dtc-kb";
// Built by `pnpm --filter @obda/dtc-kb build:kb` (run automatically by the app scripts).
import kbData from "@obda/dtc-kb/data";
import { useStore } from "zustand";
import { connectionStore } from "../connection";
import { createDtcStore, type DtcState } from "./dtc-store";

export const dtcKb = createKb(kbData.entries);

export const dtcStore = createDtcStore({
  kb: dtcKb,
  getReader() {
    const driver = connectionStore.getState().driver;
    return driver ? new DiagnosticSession(driver) : null;
  },
});

// Codes belong to the connected vehicle: forget them when the adapter disconnects.
connectionStore.subscribe((s, prev) => {
  if (prev.phase === "connected" && s.phase !== "connected") dtcStore.getState().reset();
});

export function useDtcs<T>(selector: (s: DtcState) => T): T {
  return useStore(dtcStore, selector);
}
