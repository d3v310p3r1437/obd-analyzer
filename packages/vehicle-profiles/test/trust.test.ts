import { describe, expect, it } from "vitest";
import {
  UnverifiedWriteError,
  actionWriteEligibility,
  assertWriteEligible,
  canUseForWrite,
  signalWriteEligibility,
  trustLevel,
  whitelistActions,
  writeEligibility,
} from "../src/trust.js";
import { TRACE, ecu, lockAction, profile, signal } from "./fixtures.js";

describe("trustLevel", () => {
  it("labels unverified data as experimental (UI: туршилтын)", () => {
    expect(trustLevel({ verified: true })).toBe("verified");
    expect(trustLevel({ verified: false })).toBe("experimental");
  });
});

describe("write eligibility (CLAUDE.md rule 7)", () => {
  it("allows a fully verified action", () => {
    expect(actionWriteEligibility(profile(), "LOCK")).toEqual({ ok: true });
    expect(canUseForWrite(profile(), { action: "LOCK" })).toBe(true);
    expect(() => assertWriteEligible(profile(), { action: "LOCK" })).not.toThrow();
  });

  it("refuses an unverified action without steps", () => {
    const r = actionWriteEligibility(profile(), "UNLOCK");
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.reasons).toEqual([
      'action "UNLOCK" is not verified',
      'action "UNLOCK" has no steps',
    ]);
  });

  it("refuses an action whose step is unverified", () => {
    const step = { ecu: "body", request: "2F900003", verified: false, evidence: [] };
    const pr = profile({ actions: { LOCK: lockAction({ verified: false, steps: [step] }) } });
    expect(canUseForWrite(pr, { action: "LOCK" })).toBe(false);
  });

  it("refuses an action whose step addresses an unverified ECU", () => {
    const pr = profile({
      ecus: [ecu({ name: "body", tx: 0x750, rx: 0x758, verified: false, evidence: [] })],
    });
    const r = actionWriteEligibility(pr, "LOCK");
    expect(r.ok ? [] : r.reasons).toEqual([
      'action "LOCK" step 0: ECU "body" is not verified',
      'action "LOCK" step 1: ECU "body" is not verified',
    ]);
  });

  it("refuses an action whose step addresses an unknown ECU", () => {
    const pr = profile({ ecus: [ecu()] });
    expect(canUseForWrite(pr, { action: "LOCK" })).toBe(false);
  });

  it("refuses an action with an unverified wake frame", () => {
    const wake = { method: "can_frame" as const, id: 0x750, data: "0102", verified: false, evidence: [] };
    const pr = profile({ actions: { LOCK: lockAction({ wake }) } });
    const r = actionWriteEligibility(pr, "LOCK");
    expect(r.ok ? [] : r.reasons).toEqual(['action "LOCK" wake frame is not verified']);
    const ok = profile({
      actions: { LOCK: lockAction({ wake: { ...wake, verified: true, evidence: [TRACE] } }) },
    });
    expect(canUseForWrite(ok, { action: "LOCK" })).toBe(true);
  });

  it("treats unknown and prototype names as unknown actions", () => {
    expect(canUseForWrite(profile(), { action: "ENGINE_START" })).toBe(false);
    expect(canUseForWrite(profile(), { action: "constructor" })).toBe(false);
    expect(canUseForWrite(profile(), { action: "__proto__" })).toBe(false);
  });

  it("signals: only verified signals on verified ECUs", () => {
    expect(signalWriteEligibility(profile(), "coolant_temp").ok).toBe(false);
    const verified = signal({ verified: true, evidence: [TRACE] });
    expect(signalWriteEligibility(profile({ signals: [verified] }), "coolant_temp")).toEqual({ ok: true });
    const onUnverifiedEcu = signal({ ecu: "hybrid_battery", verified: true, evidence: [TRACE] });
    expect(writeEligibility(profile({ signals: [onUnverifiedEcu] }), { signal: "coolant_temp" })).toEqual({
      ok: false,
      reasons: ['signal "coolant_temp": ECU "hybrid_battery" is not verified'],
    });
    expect(canUseForWrite(profile(), { signal: "missing" })).toBe(false);
  });

  it("assertWriteEligible throws UnverifiedWriteError with reasons", () => {
    expect(() => assertWriteEligible(profile(), { signal: "hv_block_voltages" })).toThrow(
      UnverifiedWriteError,
    );
    try {
      assertWriteEligible(profile(), { action: "UNLOCK" });
    } catch (e) {
      expect(e).toBeInstanceOf(UnverifiedWriteError);
      expect((e as UnverifiedWriteError).reasons).toHaveLength(2);
    }
  });

  it("whitelistActions lists only fully verified actions", () => {
    expect(whitelistActions(profile())).toEqual(["LOCK"]);
    expect(whitelistActions(profile({ actions: {} }))).toEqual([]);
  });
  it("refuses action names outside the command whitelist even if fully verified", () => {
    const pr = profile({ actions: { LOCK: lockAction(), HONK: lockAction() } });
    expect(actionWriteEligibility(pr, "HONK")).toEqual({
      ok: false,
      reasons: ['action "HONK" is not a whitelisted command'],
    });
    expect(whitelistActions(pr)).toEqual(["LOCK"]);
  });

  it("refuses actions missing the SECURITY §2 interlocks (without validateProfiles)", () => {
    const pr = profile({ actions: { LOCK: lockAction({ preconditions: [] }) } });
    expect(actionWriteEligibility(pr, "LOCK")).toEqual({
      ok: false,
      reasons: ['action "LOCK" is missing preconditions: speed_zero'],
    });
    expect(whitelistActions(pr)).toEqual([]);
    const start = lockAction({ preconditions: ["speed_zero", "doors_closed", "battery_ok"] });
    const r = actionWriteEligibility(profile({ actions: { ENGINE_START: start } }), "ENGINE_START");
    expect(r.ok ? [] : r.reasons).toEqual([
      'action "ENGINE_START" is missing preconditions: garage_warning_ack',
    ]);
  });

  it("refuses steps that use a service outside the action allow-list", () => {
    for (const request of [
      "1101",
      "14FFFFFF",
      "2701",
      "34004400",
      "3601",
      "3D140000",
      "2EF19001",
      "22F190",
    ]) {
      const step = { ecu: "body", request, expect: "7F", verified: true, evidence: [TRACE] };
      const pr = profile({ actions: { LOCK: lockAction({ steps: [step] }) } });
      const r = actionWriteEligibility(pr, "LOCK");
      expect(r.ok).toBe(false);
      expect((r.ok ? [] : r.reasons).some((m) => m.includes("not an allowed action service"))).toBe(true);
      expect(whitelistActions(pr)).toEqual([]);
    }
  });

  it("accepts every allowed step service with a long-enough request", () => {
    for (const request of ["1003", "2F900003", "3001FF", "31010203", "3B0101"]) {
      const step = { ecu: "body", request, expect: "50", verified: true, evidence: [TRACE] };
      expect(
        actionWriteEligibility(profile({ actions: { LOCK: lockAction({ steps: [step] }) } }), "LOCK"),
      ).toEqual({
        ok: true,
      });
    }
  });

  it("refuses step requests that are too short or not hex", () => {
    for (const request of ["2F", "10", "2F9000", "3101FF", "3001", "3B01", "2Fzz00"]) {
      const step = { ecu: "body", request, expect: "6F", verified: true, evidence: [TRACE] };
      const pr = profile({ actions: { LOCK: lockAction({ steps: [step] }) } });
      expect(canUseForWrite(pr, { action: "LOCK" })).toBe(false);
    }
  });

  it("refuses verified steps without an expected response", () => {
    const step = { ecu: "body", request: "2F900003", verified: true, evidence: [TRACE] };
    const pr = profile({ actions: { LOCK: lockAction({ steps: [step] }) } });
    expect(actionWriteEligibility(pr, "LOCK")).toEqual({
      ok: false,
      reasons: ['action "LOCK" step 0 has no expected response (expect)'],
    });
    expect(whitelistActions(pr)).toEqual([]);
  });
});
