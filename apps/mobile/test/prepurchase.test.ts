import {
  FINDING_IDS,
  NOT_CHECKED_REASONS,
  PREPURCHASE_AREAS,
  assessPrePurchase,
  decodeReadiness,
  hexToBytes,
  type OdometerReading,
  type PrePurchaseReport,
  type PrePurchaseStep,
  type VehicleScan,
} from "@obda/core";
import { createKb } from "@obda/dtc-kb";
import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import { checkText, findingText, odometerSourceText, severityLevel } from "../src/prepurchase/format";
import { createPrePurchaseStore, type PrePurchaseRunner } from "../src/prepurchase/prepurchase-store";
import { buildReportModel } from "../src/report/report-model";
import { renderReportHtml, type Translate } from "../src/report/render-html";

const VIN = "JTDKB20U793123456";
const READINESS = decodeReadiness(hexToBytes("83076525"), "since_clear"); // MIL on, 3 incomplete

const SCAN: VehicleScan = {
  protocol: { id: 6, name: "ISO 15765-4 CAN (11 bit ID, 500 kbaud)", can: true, idBits: 11 },
  ecus: ["7E8", "7E9"],
  supportedPids: [1, 0x21, 0x31, 0xa6],
  readiness: [{ ecu: "7E8", readiness: READINESS }],
  counters: { distanceSinceClearKm: 12, distanceWithMilKm: 0 },
  recentClear: {
    verdict: "likely",
    reasons: [{ code: "distance_since_clear_low", value: 12, threshold: 50, strength: "strong" }],
    heuristic: true,
    note: "battery_disconnect_also_resets",
  },
  vin: [{ ecu: "7E8", value: { vin: VIN, valid17: true } }],
  calid: [],
  cvn: [],
  ecuName: [],
  dtcs: {
    stored: [{ ecu: "7E8", dtcs: ["P0420"] }],
    pending: [{ ecu: "7E8", dtcs: [] }],
    permanent: [{ ecu: "7E8", dtcs: [] }],
  },
  errors: [],
};

const ODOMETERS: OdometerReading[] = [
  { source: "obd_pid_a6", ecu: "7E8", km: 80_000.4, verified: true },
  { source: "profile:<b>cluster</b>", ecu: "<script>x</script>", km: 160_000, verified: false },
];

const REPORT: PrePurchaseReport = {
  scan: SCAN,
  odometers: ODOMETERS,
  monitorTests: null,
  hybridBattery: null,
  assessment: assessPrePurchase({
    dtcs: SCAN.dtcs,
    readiness: READINESS,
    recentClear: SCAN.recentClear,
    distanceWithMilKm: 0,
    odometers: ODOMETERS,
  }),
  errors: [{ step: "mode06_00", code: "BUS_BUSY", message: "BUS BUSY" }],
};

const kb = createKb([]);

let tMn: Translate;
let tEn: Translate;
beforeAll(async () => {
  const make = async (lng: string) => {
    const inst = i18next.createInstance();
    await inst.init({
      lng,
      resources: { mn: { translation: mn }, en: { translation: en } },
      fallbackLng: "mn",
      interpolation: { escapeValue: false }, // as in the app; the HTML renderer escapes
    });
    return ((key: string, opts?: Record<string, unknown>) => {
      if (!inst.exists(key)) throw new Error(`missing translation key ${key}`);
      return inst.t(key, opts);
    }) as Translate;
  };
  tMn = await make("mn");
  tEn = await make("en");
});

describe("pre-purchase translations", () => {
  it("cover every area, finding, reason, status, band and step in both languages", () => {
    const keys = [
      ...PREPURCHASE_AREAS.flatMap((a) => [`prepurchase.areas.${a}`, `prepurchase.areaHelp.${a}`]),
      ...FINDING_IDS.map((id) => `prepurchase.findings.${id}`),
      ...NOT_CHECKED_REASONS.map((r) => `prepurchase.reasons.${r}`),
      ...["ok", "issue", "not_checked", "not_applicable"].map((s) => `prepurchase.status.${s}`),
      ...["good", "fair", "poor", "bad", "insufficient_data"].map((b) => `prepurchase.band.${b}`),
      ...["high", "medium", "low"].map((c) => `prepurchase.confidence.${c}`),
      ...["info", "minor", "major", "critical"].map((s) => `prepurchase.severity.${s}`),
      ...(["scan", "odometer", "monitor_tests", "assess"] satisfies PrePurchaseStep[]).map(
        (s) => `prepurchase.steps.${s}`,
      ),
    ];
    // Look keys up in each resource directly: i18next would hide a missing key behind the fallback language.
    const lookup = (res: unknown, key: string): unknown =>
      key.split(".").reduce<unknown>((o, part) => (o as Record<string, unknown> | undefined)?.[part], res);
    for (const res of [mn, en]) for (const k of keys) expect(typeof lookup(res, k), k).toBe("string");
  });
});

describe("format helpers", () => {
  it("interpolates evidence: codes joined, km rounded", () => {
    const [mismatch, stored] = [
      REPORT.assessment.findings.find((f) => f.id === "odometer_mismatch")!,
      REPORT.assessment.findings.find((f) => f.id === "stored_dtcs")!,
    ];
    expect(findingText(stored, tEn)).toBe("1 stored trouble code(s): P0420.");
    expect(findingText(mismatch, tEn)).toContain("80000 km vs 160000 km");
    expect(findingText(mismatch, tMn)).toContain("80000 км ба 160000 км");
    for (const f of REPORT.assessment.findings) expect(findingText(f, tMn)).not.toContain("{{");
  });

  it("describes checks with their reason", () => {
    const hybrid = REPORT.assessment.checks.find((c) => c.area === "hybrid_battery")!;
    expect(checkText(hybrid, tEn)).toBe("Not checked — no profile for this vehicle");
    const dtcs = REPORT.assessment.checks.find((c) => c.area === "dtcs")!;
    expect(checkText(dtcs, tEn)).toBe("Warning signs");
  });

  it("maps severities and sources", () => {
    expect(["info", "minor", "major", "critical"].map((s) => severityLevel(s as "info"))).toEqual([
      0, 2, 3, 3,
    ]);
    expect(odometerSourceText("obd_pid_a6", tEn)).toBe("OBD (PID A6)");
    expect(odometerSourceText("profile:odo_bcm", tEn)).toBe("Vehicle profile (odo_bcm)");
  });
});

describe("pre-purchase PDF report", () => {
  const html = (includeFullVin: boolean, t: Translate = tMn, lang = "mn") =>
    renderReportHtml(
      buildReportModel({
        scan: SCAN,
        freezeFrames: [],
        kb,
        vehicleName: "Prius <30>",
        adapter: null,
        generatedAt: 0,
        prePurchase: { assessment: REPORT.assessment, odometers: ODOMETERS, stepErrors: 1 },
      }),
      { t, lang, includeFullVin },
    );

  it("has the pre-purchase title, score, findings, not-checked areas and disclaimers", () => {
    const out = html(false);
    const a = REPORT.assessment;
    for (const text of [
      mn.prepurchase.reportTitle,
      `${a.score} / 100`,
      mn.prepurchase.band[a.band],
      mn.prepurchase.areas.hybrid_battery,
      mn.prepurchase.reasons.no_profile,
      mn.prepurchase.odometerTitle,
      "80000 км",
      mn.prepurchase.disclaimer,
      mn.prepurchase.estimateNote,
      mn.report.disclaimer,
      "P0420",
    ]) {
      expect(out, text).toContain(text);
    }
    expect(out).not.toContain(`<h1>${mn.report.title}</h1>`);
  });

  it("masks the VIN by default, exactly as the regular report", () => {
    expect(html(false)).toContain("***********123456");
    expect(html(false)).not.toContain(VIN);
    expect(html(true)).toContain(VIN);
  });

  it("escapes every text, including odometer sources and ECU names", () => {
    const out = html(false);
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<b>cluster</b>");
    expect(out).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(out).toContain("&lt;b&gt;cluster&lt;/b&gt;");
    expect(out).toContain("Prius &lt;30&gt;");
  });

  it("renders English", () => {
    const out = html(false, tEn, "en");
    expect(out).toContain(en.prepurchase.reportTitle);
    expect(out).toContain("1 stored trouble code(s): P0420.");
  });

  it("the regular report has no pre-purchase section", () => {
    const out = renderReportHtml(
      buildReportModel({
        scan: SCAN,
        freezeFrames: [],
        kb,
        vehicleName: null,
        adapter: null,
        generatedAt: 0,
      }),
      { t: tMn, lang: "mn", includeFullVin: false },
    );
    expect(out).not.toContain(mn.prepurchase.title);
  });
});

describe("pre-purchase store", () => {
  const deps = (runner: PrePurchaseRunner | null, printed: string[] = [], shared: string[] = []) => ({
    getRunner: () => runner,
    kb,
    getVehicleName: () => "Prius",
    getAdapter: () => "ELM327 v2.2",
    t: () => tMn,
    getLanguage: () => "mn",
    print: async (h: string) => (printed.push(h), "file:///prepurchase.pdf"),
    share: async (uri: string) => void shared.push(uri),
  });

  it("runs with progress, then prints and shares the report", async () => {
    const steps: (PrePurchaseStep | null)[] = [];
    const runner: PrePurchaseRunner = {
      run: async ({ onProgress }) => {
        for (const s of ["scan", "odometer", "monitor_tests", "assess"] as const) onProgress(s);
        return REPORT;
      },
      readFreezeFrame: async () => [],
    };
    const printed: string[] = [];
    const shared: string[] = [];
    const store = createPrePurchaseStore(deps(runner, printed, shared));
    store.subscribe((s) => steps.push(s.step));
    await store.getState().run();
    expect(store.getState()).toMatchObject({ status: "done", step: null, error: null, result: REPORT });
    expect(steps).toContain("odometer");
    expect(steps).toContain("assess");

    await store.getState().generateReport({ includeFullVin: false });
    expect(store.getState()).toMatchObject({ reportStatus: "done", reportUri: "file:///prepurchase.pdf" });
    expect(printed[0]).toContain(mn.prepurchase.reportTitle);
    expect(printed[0]).not.toContain(VIN);
    expect(shared).toEqual(["file:///prepurchase.pdf"]);
  });

  it("keeps the result when freeze frames fail", async () => {
    const store = createPrePurchaseStore(
      deps({ run: async () => REPORT, readFreezeFrame: async () => Promise.reject(new Error("x")) }),
    );
    await store.getState().run();
    expect(store.getState()).toMatchObject({ status: "done", freezeFrames: [] });
  });

  it("reports not connected and failures", async () => {
    const none = createPrePurchaseStore(deps(null));
    await none.getState().run();
    expect(none.getState()).toMatchObject({ status: "error", error: "not_connected" });

    const failing = createPrePurchaseStore(
      deps({ run: async () => Promise.reject(new Error("bus")), readFreezeFrame: async () => [] }),
    );
    await failing.getState().run();
    expect(failing.getState()).toMatchObject({ status: "error", error: "failed", result: null });

    const printFails = createPrePurchaseStore({
      ...deps({ run: async () => REPORT, readFreezeFrame: async () => [] }),
      print: async () => Promise.reject(new Error("print")),
    });
    await printFails.getState().generateReport({ includeFullVin: false }); // no result yet: no-op
    expect(printFails.getState().reportStatus).toBe("idle");
    await printFails.getState().run();
    await printFails.getState().generateReport({ includeFullVin: false });
    expect(printFails.getState().reportStatus).toBe("error");
  });

  it("cancel aborts the running check and drops its result", async () => {
    const seen: { signal: AbortSignal | null } = { signal: null };
    let finish: (r: PrePurchaseReport) => void = () => undefined;
    const store = createPrePurchaseStore(
      deps({
        run: ({ signal }) => {
          seen.signal = signal;
          return new Promise<PrePurchaseReport>((resolve) => (finish = resolve));
        },
        readFreezeFrame: async () => [],
      }),
    );
    const running = store.getState().run();
    expect(store.getState().status).toBe("running");
    store.getState().cancel();
    expect(seen.signal?.aborted).toBe(true);
    expect(store.getState().status).toBe("idle");
    finish(REPORT);
    await running;
    expect(store.getState()).toMatchObject({ status: "idle", result: null });
  });
});
