import type { DiagnosisRequest } from "@obda/diag-ai";
import { describe, expect, it, vi } from "vitest";
import { createAiStore, type AiContext } from "../src/ai/ai-store";
import { createDiagnosisRunner, type DiagnosisOutcome, type DiagnosisRunner } from "../src/ai/clients";
import { frame, offlineClient, rpm, sample } from "./ai-fixtures";

const NOW = 1_800_000_000_000;

const context = (): AiContext => ({
  readCodes: [
    { code: "P0301", kind: "stored" },
    { code: "P0171", kind: "pending" },
  ],
  freezeFrames: [frame("P0301", [rpm(800)])],
  liveSamples: [sample(NOW - 1000, rpm(900))],
  vehicle: null,
});

function store(runner: DiagnosisRunner) {
  return createAiStore({ runner, getContext: context, getLocale: () => "mn", now: () => NOW });
}

describe("AI store", () => {
  it("builds the request from the vehicle stores and shows the answer", async () => {
    const runner = vi.fn<DiagnosisRunner>(createDiagnosisRunner({ offline: offlineClient(), remote: null }));
    const s = store(runner);
    const pending = s.getState().run({ code: "P0301", includeOtherCodes: true, symptoms: "сул" });
    expect(s.getState().status).toBe("loading");
    expect(s.getState().sentCodes).toEqual(["P0301", "P0171"]);
    await pending;
    expect(s.getState().status).toBe("done");
    expect(s.getState().outcome?.source).toBe("offline");
    const req = runner.mock.calls[0]![0];
    expect(req).toMatchObject({
      dtcs: [
        { code: "P0301", status: "stored" },
        { code: "P0171", status: "pending" },
      ],
      freeze_frame: [{ name: "Engine RPM мн", value: 800, unit: "rpm" }],
      live_data: [{ name: "Engine RPM мн", value: 900, unit: "rpm" }],
      symptoms: "сул",
      locale: "mn",
    });
  });

  it("reports a malformed code without calling the runner", async () => {
    const runner = vi.fn<DiagnosisRunner>();
    const s = store(runner);
    await s.getState().run({ code: "nope", includeOtherCodes: false, symptoms: "" });
    expect(s.getState()).toMatchObject({ status: "error", error: "invalid_code" });
    expect(runner).not.toHaveBeenCalled();
  });

  it("shows an error state when even the offline answer fails", async () => {
    const s = store(() => Promise.reject(new Error("kb broken")));
    await s.getState().run({ code: "P0301", includeOtherCodes: false, symptoms: "" });
    expect(s.getState()).toMatchObject({ status: "error", error: "failed", outcome: null });
  });

  it("drops a late answer after cancel or a newer request", async () => {
    let resolveFirst: (o: DiagnosisOutcome) => void = () => undefined;
    const signals: AbortSignal[] = [];
    const runner: DiagnosisRunner = (_req: DiagnosisRequest, signal) => {
      if (signal) signals.push(signal);
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    };
    const s = store(runner);
    const first = s.getState().run({ code: "P0301", includeOtherCodes: false, symptoms: "" });
    s.getState().cancel();
    expect(s.getState().status).toBe("idle");
    expect(signals[0]?.aborted).toBe(true);
    const real = await createDiagnosisRunner({ offline: offlineClient(), remote: null })({
      dtcs: [{ code: "P0301" }],
      locale: "mn",
    });
    resolveFirst(real);
    await first;
    expect(s.getState()).toMatchObject({ status: "idle", outcome: null });
  });
});
