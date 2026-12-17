// State of the AI diagnosis screen (logic only; the screen subscribes).

import { createStore } from "zustand";
import { DiagnosisAbortedError, type DiagnosisOutcome, type DiagnosisRunner } from "./clients";
import { buildDiagnosisRequest, type DiagnosisInput } from "./request";

export interface AiForm {
  code: string;
  includeOtherCodes: boolean;
  symptoms: string;
}

export interface AiState {
  status: "idle" | "loading" | "done" | "error";
  error: "invalid_code" | "invalid_request" | "failed" | null;
  outcome: DiagnosisOutcome | null;
  /** Codes actually sent with the last request. */
  sentCodes: string[];
  run(form: AiForm): Promise<void>;
  cancel(): void;
  reset(): void;
}

/** Vehicle data the request is built from (stores of the connected vehicle). */
export type AiContext = Pick<DiagnosisInput, "readCodes" | "freezeFrames" | "liveSamples" | "vehicle">;

export interface AiDeps {
  runner: DiagnosisRunner;
  getContext(): AiContext;
  getLocale(): "mn" | "en";
  now?(): number;
}

export function createAiStore(deps: AiDeps) {
  const initial = { status: "idle" as const, error: null, outcome: null, sentCodes: [] };
  let controller: AbortController | null = null;
  return createStore<AiState>()((set) => ({
    ...initial,
    async run(form) {
      controller?.abort();
      const built = buildDiagnosisRequest({
        ...deps.getContext(),
        selectedCode: form.code,
        includeOtherCodes: form.includeOtherCodes,
        symptoms: form.symptoms,
        locale: deps.getLocale(),
        now: (deps.now ?? Date.now)(),
      });
      if (!built.ok) {
        set({ status: "error", error: built.reason, outcome: null, sentCodes: [] });
        return;
      }
      const ac = new AbortController();
      controller = ac;
      const sentCodes = built.request.dtcs.map((d) => d.code);
      set({ status: "loading", error: null, outcome: null, sentCodes });
      try {
        const outcome = await deps.runner(built.request, ac.signal);
        if (controller !== ac) return;
        set({ status: "done", outcome });
      } catch (err) {
        if (controller !== ac || err instanceof DiagnosisAbortedError) return;
        set({ status: "error", error: "failed" });
      } finally {
        if (controller === ac) controller = null;
      }
    },
    cancel() {
      controller?.abort();
      controller = null;
      set((s) => (s.status === "loading" ? { status: "idle" as const } : {}));
    },
    reset() {
      controller?.abort();
      controller = null;
      set(initial);
    },
  }));
}
