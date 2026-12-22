import type { FreezeFrame, PrePurchaseReport, PrePurchaseStep } from "@obda/core";
import type { DtcKb } from "@obda/dtc-kb";
import { createStore } from "zustand";
import { buildReportModel, type ReportModel } from "../report/report-model";
import { renderReportHtml, type Translate } from "../report/render-html";

/** Read-only operations the pre-purchase flow needs from the connected vehicle. */
export interface PrePurchaseRunner {
  run(opts: { signal: AbortSignal; onProgress(step: PrePurchaseStep): void }): Promise<PrePurchaseReport>;
  readFreezeFrame(opts: { signal: AbortSignal }): Promise<FreezeFrame[]>;
}

export interface PrePurchaseDeps {
  /** null unless an adapter is connected and the user confirmed ignition on (hard rule 4). */
  getRunner(): PrePurchaseRunner | null;
  kb: DtcKb;
  getVehicleName(): string | null;
  getAdapter(): string | null;
  t(): Translate;
  getLanguage(): string;
  /** HTML -> PDF file URI (expo-print). */
  print(html: string): Promise<string>;
  /** Opens the system share sheet (expo-sharing). */
  share(uri: string): Promise<void>;
  /** Keeps the report on the phone (report/history.ts). A failure here never stops the PDF. */
  save?(model: ReportModel): Promise<unknown>;
  now?(): number;
}

export interface PrePurchaseState {
  status: "idle" | "running" | "done" | "error";
  /** Current step while running. */
  step: PrePurchaseStep | null;
  error: "not_connected" | "failed" | null;
  result: PrePurchaseReport | null;
  freezeFrames: FreezeFrame[];
  reportStatus: "idle" | "generating" | "done" | "error";
  reportUri: string | null;
  run(): Promise<void>;
  cancel(): void;
  generateReport(opts: { includeFullVin: boolean }): Promise<void>;
  reset(): void;
}

type Data = Pick<
  PrePurchaseState,
  "status" | "step" | "error" | "result" | "freezeFrames" | "reportStatus" | "reportUri"
>;

const initial = (): Data => ({
  status: "idle",
  step: null,
  error: null,
  result: null,
  freezeFrames: [],
  reportStatus: "idle",
  reportUri: null,
});

export function createPrePurchaseStore(deps: PrePurchaseDeps) {
  let controller: AbortController | null = null;

  return createStore<PrePurchaseState>()((set, get) => ({
    ...initial(),

    async run() {
      if (get().status === "running") return;
      const runner = deps.getRunner();
      if (!runner) return set({ ...initial(), status: "error", error: "not_connected" });
      const ac = new AbortController();
      controller = ac;
      set({ ...initial(), status: "running" });
      try {
        const result = await runner.run({ signal: ac.signal, onProgress: (step) => set({ step }) });
        // Freeze frames make the PDF match the regular report; not needed for the score.
        const freezeFrames = await runner.readFreezeFrame({ signal: ac.signal }).catch(() => []);
        if (ac.signal.aborted) return;
        set({ status: "done", step: null, result, freezeFrames });
      } catch {
        if (ac.signal.aborted) return;
        set({ status: "error", step: null, error: "failed" });
      } finally {
        if (controller === ac) controller = null;
      }
    },

    cancel() {
      controller?.abort();
      controller = null;
      if (get().status === "running") set({ status: "idle", step: null });
    },

    async generateReport({ includeFullVin }) {
      const { result, freezeFrames } = get();
      if (!result || get().reportStatus === "generating") return;
      set({ reportStatus: "generating", reportUri: null });
      try {
        const model = buildReportModel({
          scan: result.scan,
          freezeFrames,
          kb: deps.kb,
          vehicleName: deps.getVehicleName(),
          adapter: deps.getAdapter(),
          generatedAt: (deps.now ?? Date.now)(),
          prePurchase: {
            assessment: result.assessment,
            odometers: result.odometers,
            stepErrors: result.errors.length,
          },
        });
        await deps.save?.(model).catch(() => undefined);
        const html = renderReportHtml(model, { t: deps.t(), lang: deps.getLanguage(), includeFullVin });
        const uri = await deps.print(html);
        set({ reportStatus: "done", reportUri: uri });
        await deps.share(uri);
      } catch {
        set({ reportStatus: "error" });
      }
    },

    reset() {
      controller?.abort();
      controller = null;
      set(initial());
    },
  }));
}
