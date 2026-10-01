import type { AllDtcs, FreezeFrame } from "@obda/core";
import { createKb, type DtcEntryInput } from "@obda/dtc-kb";
import { describe, expect, it } from "vitest";
import {
  buildDtcSections,
  createDtcStore,
  localized,
  type DtcClearer,
  type DtcReader,
} from "../src/dtc/dtc-store";

const entry = (code: string, severity: number, drive_ok: "yes" | "caution" | "no"): DtcEntryInput => ({
  code,
  system: "powertrain",
  title: { mn: `${code} гарчиг`, en: `${code} title` },
  description: { mn: "Тайлбар" },
  severity,
  drive_ok,
  common_causes: [{ text: { mn: "Шалтгаан" }, likelihood: "high" }],
  checks: [{ step: { mn: "Шалгах" }, difficulty: "easy", tools: [] }],
  sources: [{ title: "SAE J2012" }],
  review: { status: "draft" },
});

const kb = createKb([entry("P0301", 2, "caution"), entry("P0420", 1, "yes"), entry("P0217", 3, "no")]);

const DTCS: AllDtcs = {
  stored: [
    { ecu: "7E8", dtcs: ["P0420", "P0217", "P0301"] },
    { ecu: "7E9", dtcs: ["P0700"] },
  ],
  pending: [{ ecu: "7E8", dtcs: [] }],
  permanent: [],
};

describe("buildDtcSections", () => {
  it("groups by kind and ECU, sorts by severity, adds KB info", () => {
    const sections = buildDtcSections(DTCS, kb);
    expect(sections.map((s) => s.kind)).toEqual(["stored"]);
    const ecus = sections[0]!.ecus;
    expect(ecus.map((e) => [e.ecu, e.role])).toEqual([
      ["7E8", "engine"],
      ["7E9", "transmission"],
    ]);
    expect(ecus[0]!.items.map((i) => [i.code, i.severity, i.driveOk])).toEqual([
      ["P0217", 3, "no"],
      ["P0301", 2, "caution"],
      ["P0420", 1, "yes"],
    ]);
    expect(ecus[1]!.items[0]).toMatchObject({ code: "P0700", known: false, severity: null, driveOk: null });
  });

  it("counts codes and reports the worst severity", () => {
    const sections = buildDtcSections(DTCS, kb);
    expect(sections[0]).toMatchObject({ count: 4, worstSeverity: 3 });
  });

  it("returns no sections when there are no codes", () => {
    expect(buildDtcSections({ stored: [{ ecu: "7E8", dtcs: [] }], pending: [], permanent: [] }, kb)).toEqual(
      [],
    );
  });
});

describe("localized", () => {
  it("falls back to Mongolian when English is missing", () => {
    expect(localized({ mn: "Монгол", en: "English" }, "en")).toBe("English");
    expect(localized({ mn: "Монгол" }, "en")).toBe("Монгол");
    expect(localized({ mn: "Монгол", en: "English" }, "mn")).toBe("Монгол");
  });
});

describe("dtc store", () => {
  const frames: FreezeFrame[] = [{ ecu: "7E8", frame: 0, dtc: "P0301", pids: [] }];

  function reader(overrides: Partial<DtcReader> = {}): DtcReader {
    return {
      readAllDtcs: async () => ({ ...DTCS, errors: [] }),
      readFreezeFrame: async () => frames,
      ...overrides,
    };
  }

  it("reads codes and freeze frames", async () => {
    const store = createDtcStore({ getReader: () => reader(), kb, now: () => 1000 });
    await store.getState().read();
    expect(store.getState()).toMatchObject({ status: "done", readAt: 1000, freezeFrames: frames });
    expect(store.getState().sections[0]?.count).toBe(4);
  });

  it("errors when not connected", async () => {
    const store = createDtcStore({ getReader: () => null, kb });
    await store.getState().read();
    expect(store.getState()).toMatchObject({ status: "error", error: "not_connected" });
  });

  it("keeps the codes when the freeze frame fails", async () => {
    const store = createDtcStore({
      getReader: () => reader({ readFreezeFrame: async () => Promise.reject(new Error("BUS BUSY")) }),
      kb,
    });
    await store.getState().read();
    expect(store.getState().status).toBe("done");
    expect(store.getState().freezeFrames).toEqual([]);
    expect(store.getState().sections[0]?.count).toBe(4);
  });

  it("reports read failures", async () => {
    const store = createDtcStore({
      getReader: () => reader({ readAllDtcs: async () => Promise.reject(new Error("x")) }),
      kb,
    });
    await store.getState().read();
    expect(store.getState()).toMatchObject({ status: "error", error: "read_failed" });
  });

  describe("clear", () => {
    function clearer(outcome: Awaited<ReturnType<DtcClearer["clearDtcs"]>>) {
      const calls: Parameters<DtcClearer["clearDtcs"]>[0][] = [];
      const c: DtcClearer = {
        clearDtcs: async (opts) => {
          calls.push(opts);
          return outcome;
        },
      };
      return { c, calls };
    }

    it("passes the confirmation and live-write context to core and re-reads codes on success", async () => {
      const { c, calls } = clearer({ ok: true, results: [{ ecu: "7E8", cleared: true }] });
      let reads = 0;
      const store = createDtcStore({
        getReader: () => reader({ readAllDtcs: async () => (reads++, { ...DTCS, errors: [] }) }),
        getClearer: () => ({ clearer: c, isSimulator: false }),
        liveWritesEnabled: false,
        kb,
      });
      await store.getState().clear({ userConfirmed: true });
      expect(calls).toEqual([{ userConfirmed: true, liveWritesEnabled: false, isSimulator: false }]);
      expect(store.getState().clearStatus).toBe("done");
      expect(store.getState().clearResults).toEqual([{ ecu: "7E8", cleared: true }]);
      expect(reads).toBe(1);
    });

    it("shows the refusal reason and does not re-read", async () => {
      const { c } = clearer({ ok: false, reason: "engine_running" });
      let reads = 0;
      const store = createDtcStore({
        getReader: () => reader({ readAllDtcs: async () => (reads++, { ...DTCS, errors: [] }) }),
        getClearer: () => ({ clearer: c, isSimulator: true }),
        liveWritesEnabled: true,
        kb,
      });
      await store.getState().clear({ userConfirmed: true });
      expect(store.getState()).toMatchObject({ clearStatus: "refused", clearRefusal: "engine_running" });
      expect(reads).toBe(0);
    });

    it("not connected / failure", async () => {
      const store = createDtcStore({
        getReader: () => null,
        getClearer: () => null,
        liveWritesEnabled: true,
        kb,
      });
      await store.getState().clear({ userConfirmed: true });
      expect(store.getState()).toMatchObject({ clearStatus: "error" });

      const failing: DtcClearer = { clearDtcs: async () => Promise.reject(new Error("BUS BUSY")) };
      const s2 = createDtcStore({
        getReader: () => reader(),
        getClearer: () => ({ clearer: failing, isSimulator: false }),
        liveWritesEnabled: true,
        kb,
      });
      await s2.getState().clear({ userConfirmed: true });
      expect(s2.getState()).toMatchObject({ clearStatus: "error" });
    });
  });

  it("freeze frames for a specific code", async () => {
    const store = createDtcStore({ getReader: () => reader(), kb });
    await store.getState().read();
    expect(store.getState().freezeFramesFor("P0301")).toEqual(frames);
    expect(store.getState().freezeFramesFor("P0420")).toEqual([]);
  });
});
