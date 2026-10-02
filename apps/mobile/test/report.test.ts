import { decodeReadiness, hexToBytes, type FreezeFrame, type VehicleScan, decodePid } from "@obda/core";
import { createKb, type DtcEntryInput } from "@obda/dtc-kb";
import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import { buildReportModel } from "../src/report/report-model";
import { renderReportHtml, type Translate } from "../src/report/render-html";
import { createReportStore } from "../src/report/report-store";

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
