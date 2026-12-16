import { describe, expect, it } from "vitest";
import {
  DEFAULT_HYBRID_THRESHOLDS,
  HYBRID_DEMO_READINGS,
  HYBRID_FINDING_IDS,
  analyzeHybridBattery,
  assessPrePurchase,
  hybridLoadCondition,
  hybridPrePurchaseInput,
  type HybridBatteryReading,
} from "../../src/index.js";

const base = (voltages: number[], extra: Partial<HybridBatteryReading> = {}): HybridBatteryReading => ({
  blockVoltages: voltages,
  currentA: 0,
  verified: true,
  source: "test",
  ...extra,
});

const flat = (n: number, v = 15.6) => Array.from({ length: n }, () => v);
const ids = (r: ReturnType<typeof analyzeHybridBattery>) => r.findings.map((f) => f.id);

describe("hybridLoadCondition", () => {
  it("splits rest and load by the current magnitude", () => {
    expect(hybridLoadCondition(undefined)).toBe("unknown");
    expect(hybridLoadCondition(Number.NaN)).toBe("unknown");
    expect(hybridLoadCondition(0)).toBe("rest");
    expect(hybridLoadCondition(-5)).toBe("rest");
    expect(hybridLoadCondition(5.1)).toBe("load");
    expect(hybridLoadCondition(-40)).toBe("load");
  });
});

describe("analyzeHybridBattery", () => {
  it("a balanced pack at rest is healthy with high confidence", () => {
    const r = analyzeHybridBattery(base(flat(14)));
    expect(r.healthPercent).toBe(100);
    expect(r.band).toBe("good");
    expect(r.confidence).toBe("high");
    expect(r.condition).toBe("rest");
    expect(r.findings).toEqual([]);
    expect(r.stats).toMatchObject({ count: 14, spreadV: 0, medianV: 15.6, totalV: 218.4 });
    expect(r.blocks.every((b) => b.status === "ok")).toBe(true);
    expect(r.heuristic).toBe(true);
  });

  it("computes stats and per-block delta from the median", () => {
    const r = analyzeHybridBattery(base([15.0, 15.2, 15.4]));
    expect(r.stats).toEqual({
      count: 3,
      minV: 15,
      maxV: 15.4,
      medianV: 15.2,
      meanV: 15.2,
      spreadV: 0.4,
      stdDevV: 0.163,
      totalV: 45.6,
    });
    expect(r.blocks.map((b) => b.deltaV)).toEqual([-0.2, 0, 0.2]);
    expect(r.blocks.map((b) => b.index)).toEqual([1, 2, 3]);
  });

  it("an even block count uses the mean of the two middle values as median", () => {
    expect(analyzeHybridBattery(base([15, 15.2, 15.4, 15.6])).stats?.medianV).toBe(15.3);
  });

  it("flags one weak block and lowers the index", () => {
    const v = flat(14);
    v[6] = 15.2; // 0.4 V below at rest
    const r = analyzeHybridBattery(base(v));
    expect(r.blocks[6]?.status).toBe("weak");
    expect(ids(r)).toEqual(["weak_blocks", "block_spread_high"]);
    const weak = r.findings.find((f) => f.id === "weak_blocks");
    expect(weak).toMatchObject({ severity: "minor", evidence: { blocks: [7], count: 1 } });
    expect(r.healthPercent).toBeLessThan(DEFAULT_HYBRID_THRESHOLDS.goodPercent);
    expect(r.band).toBe("fair");
  });

  it("the spread penalty grows with the spread and caps", () => {
    const health = (drop: number) => {
      const v = flat(14);
      v[0] = 15.6 - drop;
      return analyzeHybridBattery(base(v)).healthPercent ?? -1;
    };
    expect(health(0.2)).toBe(100);
    expect(health(0.45)).toBeGreaterThan(health(0.8));
    expect(health(0.8)).toBeGreaterThan(health(1.5));
    expect(health(5)).toBe(
      100 - DEFAULT_HYBRID_THRESHOLDS.spreadMaxPenalty - DEFAULT_HYBRID_THRESHOLDS.weakFirst,
    );
    expect(health(5)).toBe(health(10));
  });

  it("is more lenient under load (limits scaled by the load factor)", () => {
    const v = flat(14);
    v[3] = 15.2;
    const rest = analyzeHybridBattery(base(v, { currentA: 1 }));
    const load = analyzeHybridBattery(base(v, { currentA: 40 }));
    expect(load.condition).toBe("load");
    expect(load.spreadLimits.good).toBeCloseTo(0.45);
    expect(load.healthPercent ?? 0).toBeGreaterThan(rest.healthPercent ?? 0);
    expect(load.blocks[3]?.status).toBe("ok"); // 0.4 V < 0.45 V
  });

  it("unknown load uses the lenient limits but low confidence", () => {
    const r = analyzeHybridBattery(base(flat(14), { currentA: undefined }));
    expect(r.condition).toBe("unknown");
    expect(r.spreadLimits.good).toBeCloseTo(0.45);
    expect(r.confidence).toBe("low");
    expect(ids(r)).toContain("conditions_unknown");
  });

  it("several weak blocks are a major finding and cost more", () => {
    const v = flat(14);
    v[1] = 15.1;
    v[8] = 15.15;
    v[12] = 15.2;
    const r = analyzeHybridBattery(base(v));
    const weak = r.findings.find((f) => f.id === "weak_blocks");
    expect(weak).toMatchObject({ severity: "major", evidence: { blocks: [2, 9, 13], count: 3 } });
    expect(weak?.penalty).toBe(
      DEFAULT_HYBRID_THRESHOLDS.weakFirst + 2 * DEFAULT_HYBRID_THRESHOLDS.extraWeakEach,
    );
  });

  it("reports blocks above the median as info only", () => {
    const v = flat(14);
    v[0] = 16.0;
    const r = analyzeHybridBattery(base(v));
    expect(r.blocks[0]?.status).toBe("high");
    expect(r.findings.find((f) => f.id === "high_blocks")).toMatchObject({
      severity: "info",
      penalty: 0,
      evidence: { blocks: [1] },
    });
  });

  it("drops invalid values, never counts them as healthy blocks", () => {
    const v = flat(14);
    v[2] = Number.NaN;
    v[5] = 0;
    v[9] = 99;
    const r = analyzeHybridBattery(base(v));
    expect(r.stats?.count).toBe(11);
    expect(r.blocks.filter((b) => b.status === "invalid").map((b) => b.index)).toEqual([3, 6, 10]);
    expect(r.findings.find((f) => f.id === "invalid_values")?.evidence).toEqual({ blocks: [3, 6, 10] });
    expect(r.confidence).toBe("low");
  });

  it("needs at least two valid blocks", () => {
    for (const voltages of [[], [15.6], [15.6, Number.NaN]]) {
      const r = analyzeHybridBattery(base(voltages));
      expect(r.healthPercent).toBeNull();
      expect(r.band).toBe("insufficient_data");
      expect(r.stats).toBeNull();
      expect(r.confidence).toBe("low");
      expect(hybridPrePurchaseInput(r)).toBeUndefined();
    }
  });

  it("flags a block count that differs from the profile", () => {
    const r = analyzeHybridBattery(base(flat(13), { expectedBlocks: 14 }));
    expect(r.findings.find((f) => f.id === "block_count_mismatch")?.evidence).toEqual({
      expected: 14,
      actual: 13,
    });
    expect(r.confidence).toBe("low");
  });

  it("unverified profiles cap confidence at medium", () => {
    const r = analyzeHybridBattery(base(flat(14), { verified: false }));
    expect(r.confidence).toBe("medium");
    expect(ids(r)).toEqual(["unverified_profile"]);
    expect(hybridPrePurchaseInput(r)).toEqual({ healthPercent: 100, verified: false });
  });

  it("uses internal resistance when every block has one", () => {
    const ir = Array.from({ length: 14 }, () => 22);
    ir[4] = 40;
    const r = analyzeHybridBattery(base(flat(14), { internalResistancesMohm: ir }));
    expect(r.resistance).toEqual({ minMohm: 22, maxMohm: 40, medianMohm: 22, ratio: 1.82 });
    expect(r.blocks[4]).toMatchObject({ resistanceMohm: 40, status: "weak" });
    expect(r.findings[0]).toMatchObject({
      id: "resistance_spread_high",
      severity: "major",
      evidence: { blocks: [5] },
    });
    expect(r.healthPercent).toBeLessThan(85);
  });

  it("ignores resistances that do not line up with the blocks", () => {
    const r = analyzeHybridBattery(base(flat(14), { internalResistancesMohm: [22, 40] }));
    expect(r.resistance).toBeNull();
    expect(r.blocks[0]?.resistanceMohm).toBeUndefined();
  });

  it("temperature spread and heat are findings", () => {
    const r = analyzeHybridBattery(base(flat(14), { temperaturesC: [25, 38, Number.NaN, 52] }));
    expect(r.temperature).toEqual({ minC: 25, maxC: 52, spreadC: 27 });
    expect(r.findings.find((f) => f.id === "temperature_spread_high")).toMatchObject({
      severity: "major",
      penalty: DEFAULT_HYBRID_THRESHOLDS.temperatureMaxPenalty,
    });
    expect(ids(r)).toContain("temperature_high");

    const mild = analyzeHybridBattery(base(flat(14), { temperaturesC: [25, 32] }));
    expect(mild.findings.find((f) => f.id === "temperature_spread_high")?.severity).toBe("minor");
    expect(analyzeHybridBattery(base(flat(14), { temperaturesC: [25, 29] })).findings).toEqual([]);
  });

  it("notes a state of charge outside the usual window", () => {
    expect(ids(analyzeHybridBattery(base(flat(14), { socPercent: 30 })))).toEqual(["soc_out_of_range"]);
    expect(ids(analyzeHybridBattery(base(flat(14), { socPercent: 85.4 })))).toEqual(["soc_out_of_range"]);
    expect(analyzeHybridBattery(base(flat(14), { socPercent: 60 })).findings).toEqual([]);
  });

  it("sorts findings by severity, then penalty, and keys them for i18n", () => {
    const r = analyzeHybridBattery(HYBRID_DEMO_READINGS.worn_under_load);
    const order = { major: 0, minor: 1, info: 2 } as const;
    for (let i = 1; i < r.findings.length; i++) {
      const a = r.findings[i - 1];
      const b = r.findings[i];
      if (!a || !b) continue;
      expect(
        order[a.severity] < order[b.severity] || (a.severity === b.severity && a.penalty >= b.penalty),
      ).toBe(true);
    }
    for (const f of r.findings) {
      expect(HYBRID_FINDING_IDS).toContain(f.id);
      expect(f.textKey).toBe(`hybrid.findings.${f.id}`);
    }
  });

  it("accepts threshold overrides", () => {
    const v = flat(14);
    v[0] = 15.2;
    expect(analyzeHybridBattery(base(v), { spreadGoodV: 0.5, weakDeltaV: 0.5 }).findings).toEqual([]);
  });

  it("the index is always within 0-100", () => {
    const awful = Array.from({ length: 14 }, (_, i) => (i % 2 === 0 ? 10 : 16));
    const r = analyzeHybridBattery(
      base(awful, {
        internalResistancesMohm: awful.map((_, i) => (i % 2 === 0 ? 90 : 20)),
        temperaturesC: [10, 45],
      }),
    );
    expect(r.healthPercent).toBeGreaterThanOrEqual(0);
    expect(r.healthPercent).toBeLessThanOrEqual(100);
    expect(r.band).toBe("bad");
  });
});

describe("demo readings", () => {
  it("cover a healthy, a weak-block and a worn pack", () => {
    const healthy = analyzeHybridBattery(HYBRID_DEMO_READINGS.healthy);
    const weak = analyzeHybridBattery(HYBRID_DEMO_READINGS.one_weak_block);
    const worn = analyzeHybridBattery(HYBRID_DEMO_READINGS.worn_under_load);
    expect(healthy.band).toBe("good");
    expect(weak.band).toBe("fair");
    expect(weak.blocks.filter((b) => b.status === "weak").map((b) => b.index)).toEqual([7]);
    expect(worn.condition).toBe("load");
    expect(["poor", "bad"]).toContain(worn.band);
    for (const r of Object.values(HYBRID_DEMO_READINGS)) {
      expect(r.verified).toBe(false);
      expect(r.source).toBe("demo");
      expect(r.blockVoltages).toHaveLength(r.expectedBlocks ?? -1);
    }
  });

  it("feeds the pre-purchase check", () => {
    const weak = hybridPrePurchaseInput(analyzeHybridBattery(HYBRID_DEMO_READINGS.one_weak_block));
    expect(weak?.verified).toBe(false);
    const a = assessPrePurchase({ hybridBattery: weak });
    expect(a.findings.map((f) => f.id)).toContain("hybrid_battery_weak");
  });
});
