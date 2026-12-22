import { decodeReadiness, hexToBytes, type FreezeFrame, type VehicleScan, decodePid } from "@obda/core";
import { createKb, type DtcEntryInput } from "@obda/dtc-kb";
import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import { buildReportModel } from "../src/report/report-model";
import { renderReportHtml, type Translate } from "../src/report/render-html";
import { createReportStore } from "../src/report/report-store";
import { createMemorySyncStorage } from "../src/garage-sync/sqlite-storage";
import { createReportHistory } from "../src/report/history";
import type { ReportModel } from "../src/report/report-model";

const entry = (code: string, severity: number, extra: Partial<DtcEntryInput> = {}): DtcEntryInput => ({
  code,
  system: "powertrain",
  title: { mn: `${code} монгол гарчиг`, en: `${code} title` },
  description: { mn: "Монгол тайлбар", en: "English description" },
  severity,
  drive_ok: severity === 3 ? "no" : "caution",
  common_causes: [{ text: { mn: "Шалтгаан 1" }, likelihood: "high" }],
  checks: [
    { step: { mn: "Алхам 1" }, difficulty: "easy", tools: ["мультиметр"] },
    { step: { mn: "Алхам 2" }, difficulty: "medium", tools: [] },
    { step: { mn: "Алхам 3" }, difficulty: "hard", tools: [] },
    { step: { mn: "Алхам 4" }, difficulty: "hard", tools: [] },
  ],
  sources: [{ title: "SAE J2012" }],
  review: { status: "draft" },
  ...extra,
});

const kb = createKb([
  entry("P0301", 2),
  entry("P0AA6", 3, { safety_topic: "high_voltage", professional_required: true }),
]);

const SCAN: VehicleScan = {
  protocol: { id: 6, name: "ISO 15765-4 CAN (11 bit ID, 500 kbaud)", can: true, idBits: 11 },
  ecus: ["7E8"],
  supportedPids: [1, 12, 13],
  readiness: [{ ecu: "7E8", readiness: decodeReadiness(hexToBytes("83 07 65 25"), "since_clear") }],
  counters: { distanceSinceClearKm: 12 },
  recentClear: {
    verdict: "likely",
    reasons: [{ code: "distance_since_clear_low", value: 12, threshold: 50, strength: "strong" }],
    heuristic: true,
    note: "battery_disconnect_also_resets",
  },
  vin: [{ ecu: "7E8", value: { vin: "1D4GP00R55B123456", valid17: true } }],
  calid: [],
  cvn: [],
  ecuName: [],
  dtcs: {
    stored: [{ ecu: "7E8", dtcs: ["P0301", "P0AA6", "P1234"] }],
    pending: [],
    permanent: [],
  },
  errors: [],
};

const FRAMES: FreezeFrame[] = [
  { ecu: "7E8", frame: 0, dtc: "P0301", pids: [{ frame: 0, ...decodePid(0x0c, hexToBytes("1AF8")) }] },
];

let tMn: Translate;
let tEn: Translate;
beforeAll(async () => {
  const make = async (lng: string) => {
    const inst = i18next.createInstance();
    await inst.init({
      lng,
      resources: { mn: { translation: mn }, en: { translation: en } },
      fallbackLng: "mn",
    });
    return ((key: string, opts?: Record<string, unknown>) => {
      if (!inst.exists(key)) throw new Error(`missing translation key ${key}`);
      return inst.t(key, opts);
    }) as Translate;
  };
  tMn = await make("mn");
  tEn = await make("en");
});

const model = () =>
  buildReportModel({
    scan: SCAN,
    freezeFrames: FRAMES,
    kb,
    vehicleName: "Миний <Prius> & 'test'",
    adapter: "ELM327 v2.2",
    generatedAt: Date.UTC(2026, 9, 2, 3, 4),
  });

describe("buildReportModel", () => {
  it("summarises codes, worst severity and MIL", () => {
    const m = model();
    expect(m.summary).toEqual({ totalCodes: 3, worstSeverity: 3, mil: true, reportedDtcCount: 3 });
    expect(m.vin).toEqual({ full: "1D4GP00R55B123456", masked: "***********123456" });
    expect(m.details["P0301"]?.known).toBe(true);
    expect(m.details["P1234"]?.known).toBe(false);
    expect(m.readiness?.incomplete).toEqual(["catalyst", "evap_system", "o2_sensor"]);
  });
});

describe("renderReportHtml", () => {
  it("masks the VIN by default and includes it only when asked", () => {
    const html = renderReportHtml(model(), { t: tMn, lang: "mn", includeFullVin: false });
    expect(html).toContain("***********123456");
    expect(html).not.toContain("1D4GP00R55B123456");
    expect(renderReportHtml(model(), { t: tMn, lang: "mn", includeFullVin: true })).toContain(
      "1D4GP00R55B123456",
    );
  });

  it("escapes user-provided text", () => {
    const html = renderReportHtml(model(), { t: tMn, lang: "mn", includeFullVin: false });
    expect(html).toContain("Миний &lt;Prius&gt; &amp; &#39;test&#39;");
    expect(html).not.toContain("<Prius>");
  });

  it("contains codes, explanations, top checks, warnings, freeze frame, readiness and disclaimer", () => {
    const html = renderReportHtml(model(), { t: tMn, lang: "mn", includeFullVin: false });
    for (const text of [
      "P0301 монгол гарчиг",
      "Монгол тайлбар",
      "Алхам 1",
      "Алхам 3",
      "P1234",
      mn.dtc.professional,
      mn.dtc.draft,
      mn.dtc.freezeFrame,
      "1726",
      mn.report.disclaimer,
      mn.report.recentClear.likely,
      "ISO 15765-4",
    ]) {
      expect(html, text).toContain(text);
    }
    expect(html).not.toContain("Алхам 4"); // only the first 3 checks
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
  });

  it("renders English with English KB text where available", () => {
    const html = renderReportHtml(model(), { t: tEn, lang: "en", includeFullVin: false });
    expect(html).toContain("P0301 title");
    expect(html).toContain("English description");
    expect(html).toContain(en.report.disclaimer);
  });

  it("no codes -> a clear 'no codes' line", () => {
    const m = buildReportModel({
      scan: { ...SCAN, dtcs: { stored: [], pending: [], permanent: [] } },
      freezeFrames: [],
      kb,
      vehicleName: null,
      adapter: null,
      generatedAt: 0,
    });
    expect(renderReportHtml(m, { t: tMn, lang: "mn", includeFullVin: false })).toContain(mn.dtc.none);
  });
});

describe("report store", () => {
  it("scans, renders, prints and shares", async () => {
    const printed: string[] = [];
    const shared: string[] = [];
    const store = createReportStore({
      getScanner: () => ({ scanVehicle: async () => SCAN, readFreezeFrame: async () => FRAMES }),
      kb,
      getVehicleName: () => "Prius",
      getAdapter: () => "ELM327 v2.2",
      t: () => tMn,
      getLanguage: () => "mn",
      print: async (html) => (printed.push(html), "file:///report.pdf"),
      share: async (uri) => void shared.push(uri),
    });
    await store.getState().generate({ includeFullVin: false });
    expect(store.getState()).toMatchObject({ status: "done", uri: "file:///report.pdf" });
    expect(printed[0]).toContain("P0301");
    expect(shared).toEqual(["file:///report.pdf"]);
  });

  it("errors when not connected or printing fails", async () => {
    const base = {
      kb,
      getVehicleName: () => null,
      getAdapter: () => null,
      t: () => tMn,
      getLanguage: () => "mn",
      share: async () => undefined,
    };
    const none = createReportStore({ ...base, getScanner: () => null, print: async () => "x" });
    await none.getState().generate({ includeFullVin: false });
    expect(none.getState()).toMatchObject({ status: "error", error: "not_connected" });

    const failing = createReportStore({
      ...base,
      getScanner: () => ({ scanVehicle: async () => SCAN, readFreezeFrame: async () => [] }),
      print: async () => Promise.reject(new Error("print")),
    });
    await failing.getState().generate({ includeFullVin: false });
    expect(failing.getState()).toMatchObject({ status: "error", error: "failed" });
  });
});

describe("report history (reports kept on the phone)", () => {
  const ids = () => {
    let n = 0;
    return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  };
  const setup = (initial: string | null = null, max?: number) => {
    const storage = createMemorySyncStorage(initial);
    const printed: { model: ReportModel; includeFullVin: boolean }[] = [];
    const shared: string[] = [];
    let clock = 1_000;
    const history = createReportHistory({
      storage,
      print: async (m, { includeFullVin }) => (
        printed.push({ model: m, includeFullVin }),
        "file:///again.pdf"
      ),
      share: async (uri) => void shared.push(uri),
      now: () => (clock += 1_000),
      newId: ids(),
      ...(max === undefined ? {} : { max }),
    });
    return { storage, history, printed, shared };
  };

  it("keeps a new report first and restores the list after a restart", async () => {
    const a = setup();
    await a.history.getState().add(model(), "veh-1");
    const second = await a.history.getState().add({ ...model(), vehicleName: "Second" }, null);
    expect(a.history.getState().reports.map((r) => r.id)).toEqual([second, expect.any(String)]);

    const b = setup(a.storage.value);
    await b.history.getState().hydrate();
    const restored = b.history.getState().reports;
    expect(restored).toHaveLength(2);
    expect(restored[0]?.model.vehicleName).toBe("Second");
    expect(restored[1]?.vehicleId).toBe("veh-1");
    // The saved copy makes the same PDF as the original.
    const html = (m: ReportModel) => renderReportHtml(m, { t: tMn, lang: "mn", includeFullVin: false });
    expect(html(restored[1]!.model)).toBe(html(model()));
  });

  it("keeps at most the newest reports", async () => {
    const { history } = setup(null, 2);
    for (const name of ["one", "two", "three"])
      await history.getState().add({ ...model(), vehicleName: name }, null);
    expect(history.getState().reports.map((r) => r.model.vehicleName)).toEqual(["three", "two"]);
  });

  it("removes a report and saves the change", async () => {
    const { history, storage } = setup();
    const id = await history.getState().add(model(), null);
    await history.getState().remove(id);
    expect(history.getState().reports).toEqual([]);
    expect(JSON.parse(storage.value ?? "{}")).toEqual({ v: 1, reports: [], deletedIds: [id] });
  });

  it("drops saved entries that no longer read and keeps the rest", async () => {
    const good = { id: "a", savedAt: 5, vehicleId: null, model: JSON.parse(JSON.stringify(model())) };
    const raw = JSON.stringify({ v: 1, reports: [good, { id: "b", savedAt: 6, model: { nope: true } }, 42] });
    const { history } = setup(raw);
    await history.getState().hydrate();
    expect(history.getState().reports.map((r) => r.id)).toEqual(["a"]);

    for (const bad of ["not json", JSON.stringify({ v: 2, reports: [good] })]) {
      const other = setup(bad);
      await other.history.getState().hydrate();
      expect(other.history.getState().reports).toEqual([]);
    }
  });

  it("shares a saved report again, with the full VIN only when asked", async () => {
    const { history, printed, shared } = setup();
    const id = await history.getState().add(model(), null);
    await history.getState().share(id, { includeFullVin: true });
    expect(printed[0]?.includeFullVin).toBe(true);
    expect(shared).toEqual(["file:///again.pdf"]);
    expect(history.getState()).toMatchObject({ sharingId: null, error: null });
  });

  it("reports a failed share and stays usable", async () => {
    const storage = createMemorySyncStorage();
    const history = createReportHistory({
      storage,
      print: async () => {
        throw new Error("print failed");
      },
      share: async () => undefined,
    });
    const id = await history.getState().add(model(), null);
    await history.getState().share(id, { includeFullVin: false });
    expect(history.getState()).toMatchObject({ sharingId: null, error: "share_failed" });
  });

  it("is saved by the report screen's flow, and a failed save does not stop the PDF", async () => {
    const saved: ReportModel[] = [];
    const deps = {
      getScanner: () => ({ scanVehicle: async () => SCAN, readFreezeFrame: async () => FRAMES }),
      kb,
      getVehicleName: () => "Prius",
      getAdapter: () => null,
      t: () => tMn,
      getLanguage: () => "mn",
      print: async () => "file:///r.pdf",
      share: async () => undefined,
    };
    const ok = createReportStore({ ...deps, save: async (m) => void saved.push(m) });
    await ok.getState().generate({ includeFullVin: false });
    expect(saved).toHaveLength(1);
    expect(saved[0]?.summary.totalCodes).toBe(3);

    const failing = createReportStore({
      ...deps,
      save: async () => {
        throw new Error("disk full");
      },
    });
    await failing.getState().generate({ includeFullVin: false });
    expect(failing.getState()).toMatchObject({ status: "done", uri: "file:///r.pdf" });
  });
});
