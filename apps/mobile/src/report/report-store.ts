import type { FreezeFrame, VehicleScan } from "@obda/core";
import type { DtcKb } from "@obda/dtc-kb";
import { createStore } from "zustand";
import { buildReportModel, type ReportModel } from "./report-model";
import { renderReportHtml, type Translate } from "./render-html";

export interface ReportScanner {
  scanVehicle(): Promise<VehicleScan>;
  readFreezeFrame(): Promise<FreezeFrame[]>;
}

export interface ReportDeps {
  getScanner(): ReportScanner | null;
  kb: DtcKb;
  getVehicleName(): string | null;
  getAdapter(): string | null;
  t(): Translate;
  getLanguage(): string;
  /** HTML -> PDF file URI (expo-print). */
  print(html: string): Promise<string>;
  /** Opens the system share sheet (expo-sharing). */
  share(uri: string): Promise<void>;
  /** Keeps the report on the phone (./history.ts). A failure here never stops the PDF. */
  save?(model: ReportModel): Promise<unknown>;
  now?(): number;
}

export interface ReportState {
  status: "idle" | "generating" | "done" | "error";
  error: "not_connected" | "failed" | null;
  uri: string | null;
  generate(opts: { includeFullVin: boolean }): Promise<void>;
}

export function createReportStore(deps: ReportDeps) {
  return createStore<ReportState>()((set) => ({
    status: "idle",
    error: null,
    uri: null,
    async generate({ includeFullVin }) {
      const scanner = deps.getScanner();
      if (!scanner) return set({ status: "error", error: "not_connected" });
      set({ status: "generating", error: null, uri: null });
      try {
        const scan = await scanner.scanVehicle();
        const freezeFrames = await scanner.readFreezeFrame().catch(() => []);
        const model = buildReportModel({
          scan,
          freezeFrames,
          kb: deps.kb,
          vehicleName: deps.getVehicleName(),
          adapter: deps.getAdapter(),
          generatedAt: (deps.now ?? Date.now)(),
        });
        await deps.save?.(model).catch(() => undefined);
        const html = renderReportHtml(model, { t: deps.t(), lang: deps.getLanguage(), includeFullVin });
        const uri = await deps.print(html);
        set({ status: "done", uri });
        await deps.share(uri);
      } catch {
        set({ status: "error", error: "failed" });
      }
    },
  }));
}
