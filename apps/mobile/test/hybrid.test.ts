import {
  HYBRID_DEMO_READINGS,
  HYBRID_FINDING_IDS,
  PREPURCHASE_STEPS,
  analyzeHybridBattery,
  type HybridBand,
  type HybridFinding,
} from "@obda/core";
import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import {
  blockBars,
  deltaLabel,
  hybridBandLevel,
  hybridFindingText,
  hybridFindingValues,
  hybridSeverityLevel,
} from "../src/hybrid/format";
import type { Translate } from "../src/report/render-html";

let t: Translate;

beforeAll(async () => {
  const i = i18next.createInstance();
  await i.init({ lng: "mn", resources: { mn: { translation: mn }, en: { translation: en } } });
  t = ((key, options) => i.t(key, options)) as Translate;
});

const BANDS: HybridBand[] = ["good", "fair", "poor", "bad", "insufficient_data"];

describe("hybrid translations", () => {
  it("every finding, band, condition and block status has mn and en text", () => {
    for (const res of [mn, en]) {
      for (const id of HYBRID_FINDING_IDS) expect(res.hybrid.findings[id], id).toBeTruthy();
      for (const b of BANDS) expect(res.hybrid.band[b], b).toBeTruthy();
      for (const c of ["rest", "load", "unknown"] as const) expect(res.hybrid.condition[c]).toBeTruthy();
      for (const s of ["ok", "weak", "high", "invalid"] as const)
        expect(res.hybrid.blockStatus[s]).toBeTruthy();
      for (const d of Object.keys(HYBRID_DEMO_READINGS)) {
        expect(res.hybrid.demo[d as keyof typeof res.hybrid.demo]).toBeTruthy();
      }
      for (const step of PREPURCHASE_STEPS) expect(res.prepurchase.steps[step], step).toBeTruthy();
      expect(res.prepurchase.reasons.no_profile).toBeTruthy();
    }
  });

  it("finding texts interpolate every value (no {{ }} left)", () => {
    for (const reading of Object.values(HYBRID_DEMO_READINGS)) {
      for (const f of analyzeHybridBattery(reading).findings) {
        const text = hybridFindingText(f, t);
        expect(text, f.id).not.toMatch(/\{\{|\}\}/);
        expect(text).toMatch(/[А-Яа-яӨөҮү]/);
      }
    }
  });
});

describe("hybrid format helpers", () => {
  it("joins block lists and fixes voltages to 2 decimals", () => {
    const f: HybridFinding = {
      id: "block_spread_high",
      severity: "minor",
      textKey: "hybrid.findings.block_spread_high",
      penalty: 5,
      evidence: { spreadV: 0.4, limitV: 0.3, minV: 15.2, maxV: 15.6, blocks: [7, 11] },
    };
    expect(hybridFindingValues(f)).toEqual({
      spreadV: "0.40",
      limitV: "0.30",
      minV: "15.20",
      maxV: "15.60",
      blocks: "7, 11",
    });
    expect(hybridFindingText(f, t)).toContain("0.40 V");
  });

  it("maps severities and bands onto the color scale", () => {
    expect([hybridSeverityLevel("info"), hybridSeverityLevel("minor"), hybridSeverityLevel("major")]).toEqual(
      [0, 2, 3],
    );
    expect(BANDS.map(hybridBandLevel)).toEqual([1, 2, 3, 3, 0]);
  });

  it("block bars zoom to the voltage range and mark weak blocks", () => {
    const a = analyzeHybridBattery(HYBRID_DEMO_READINGS.one_weak_block);
    const bars = blockBars(a);
    expect(bars).toHaveLength(14);
    const weak = bars[6];
    expect(weak?.level).toBe(3);
    expect(weak?.label).toBe("15.22 V");
    for (const b of bars) {
      expect(b.fraction).toBeGreaterThan(0);
      expect(b.fraction).toBeLessThanOrEqual(1);
      if (b !== weak) expect(b.fraction).toBeGreaterThan(weak?.fraction ?? 1);
    }
  });

  it("invalid blocks get an empty bar and no delta", () => {
    const a = analyzeHybridBattery({
      blockVoltages: [15.6, Number.NaN, 15.5],
      currentA: 0,
      verified: true,
      source: "t",
    });
    const bars = blockBars(a);
    expect(bars[1]).toEqual({ index: 2, fraction: 0, label: "—", level: 0 });
    expect(a.blocks[1] && deltaLabel(a.blocks[1])).toBe("");
    expect(a.blocks[0] && deltaLabel(a.blocks[0])).toBe("+0.05 V");
    expect(a.blocks[2] && deltaLabel(a.blocks[2])).toBe("−0.05 V");
  });

  it("no valid block gives empty bars without throwing", () => {
    const a = analyzeHybridBattery({ blockVoltages: [Number.NaN], verified: false, source: "t" });
    expect(blockBars(a)).toEqual([{ index: 1, fraction: 0, label: "—", level: 0 }]);
  });
});
