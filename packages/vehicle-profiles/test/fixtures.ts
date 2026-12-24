import type { Action, Ecu, Signal, VehicleProfile } from "../src/schema.js";

// Test-only data. Ids, requests and formulas are invented — not a real vehicle (real profiles: P2-03).

export const TRACE = "toyota/test-prius/2026-12-01-fixture";

export function ecu(overrides: Partial<Ecu> = {}): Ecu {
  return {
    name: "engine",
    tx: 0x7e0,
    rx: 0x7e8,
    protocol: "UDS",
    verified: true,
    evidence: [TRACE],
    ...overrides,
  };
}

export function signal(overrides: Partial<Signal> = {}): Signal {
  return {
    id: "coolant_temp",
    ecu: "engine",
    request: "22F405",
    decode: { type: "formula", offset: 3, expr: "A-40", unit: "°C" },
    verified: false,
    evidence: [],
    ...overrides,
  };
}

export function lockAction(overrides: Partial<Action> = {}): Action {
  return {
    wake: { method: "none" },
    preconditions: ["speed_zero"],
    steps: [
      { ecu: "body", request: "2F900003", expect: "6F9000", verified: true, evidence: [TRACE] },
      { ecu: "body", request: "2F900000", expect: "6F9000", verified: true, evidence: [TRACE] },
    ],
    verified: true,
    ...overrides,
  };
}

/** A complete, valid profile (output shape, so it also works where a parsed profile is expected). */
export function profile(overrides: Partial<VehicleProfile> = {}): VehicleProfile {
  return {
    id: "test-prius",
    make: "Toyota",
    models: ["Prius"],
    years: [2009, 2015],
    markets: ["JDM", "US"],
    match: { vin_wmi: ["JTD"], calid_prefix: ["TST01"] },
    bus: { obd_protocol: "ISO15765_11_500", can_fd: false, secure_gateway: false },
    ecus: [
      ecu(),
      ecu({ name: "body", tx: 0x750, rx: 0x758 }),
      ecu({
        name: "hybrid_battery",
        tx: 0x7e3,
        rx: 0x7eb,
        protocol: "TOYOTA_21",
        verified: false,
        evidence: [],
      }),
    ],
    signals: [
      signal(),
      signal({
        id: "hv_block_voltages",
        ecu: "hybrid_battery",
        request: "2181",
        decode: { type: "array_u16be", offset: 2, count: 3, scale: 0.5, unit: "V" },
      }),
    ],
    actions: {
      LOCK: lockAction(),
      UNLOCK: {
        wake: { method: "none" },
        preconditions: ["speed_zero", "engine_off_or_ignition_off"],
        steps: [],
        verified: false,
      },
    },
    features: { hybrid_battery_health: true, mode06: true },
    ...overrides,
  };
}
