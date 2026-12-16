// Synthetic HV battery snapshots for the app's demo mode and tests. They are NOT recorded from a
// vehicle: the shapes follow a 14-block NiMH pack (Toyota Prius-like) but every number is made up.
// Replace/extend with real traces from tools/simulator/traces/ once P0-08 has them.

import type { HybridBatteryReading } from "./battery.js";

export type HybridDemoId = "healthy" | "one_weak_block" | "worn_under_load";

const healthyVoltages = [
  15.62, 15.6, 15.64, 15.61, 15.63, 15.59, 15.62, 15.6, 15.61, 15.63, 15.6, 15.62, 15.61, 15.6,
];

export const HYBRID_DEMO_READINGS: Readonly<Record<HybridDemoId, HybridBatteryReading>> = {
  healthy: {
    blockVoltages: healthyVoltages,
    expectedBlocks: 14,
    currentA: 1.2,
    socPercent: 58,
    temperaturesC: [24.5, 25.1, 24.8],
    internalResistancesMohm: [21, 22, 21, 22, 21, 21, 22, 21, 22, 21, 22, 21, 21, 22],
    chemistry: "nimh",
    verified: false,
    source: "demo",
  },
  one_weak_block: {
    blockVoltages: [
      15.58, 15.57, 15.6, 15.59, 15.56, 15.58, 15.22, 15.57, 15.59, 15.58, 15.6, 15.57, 15.58, 15.59,
    ],
    expectedBlocks: 14,
    currentA: -0.8,
    socPercent: 55,
    temperaturesC: [27.2, 28, 27.6],
    internalResistancesMohm: [23, 23, 24, 23, 24, 23, 33, 23, 24, 23, 23, 24, 23, 23],
    chemistry: "nimh",
    verified: false,
    source: "demo",
  },
  worn_under_load: {
    blockVoltages: [
      14.92, 14.71, 14.95, 14.88, 14.2, 14.9, 14.35, 14.93, 14.86, 14.91, 14.12, 14.89, 14.94, 14.9,
    ],
    expectedBlocks: 14,
    currentA: 42,
    socPercent: 47,
    temperaturesC: [33.5, 41.8, 35],
    internalResistancesMohm: [28, 30, 28, 29, 47, 28, 44, 29, 28, 28, 51, 29, 28, 29],
    chemistry: "nimh",
    verified: false,
    source: "demo",
  },
};
