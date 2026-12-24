import { describe, expect, it } from "vitest";
import { makeDir, validateProfileFiles, validateProfiles } from "../src/index.js";
import { TRACE, ecu, lockAction, profile, signal } from "./fixtures.js";

const issues = (...profiles: unknown[]) => validateProfiles(profiles).map((i) => `${i.profile}:${i.rule}`);

describe("validateProfiles", () => {
  it("passes valid profiles", () => {
    expect(issues(profile(), profile({ id: "test-aqua" }))).toEqual([]);
  });

  it("reports schema errors with the profile id (or ?)", () => {
    expect(issues(profile({ years: [2015, 2009] }))).toEqual(["test-prius:schema"]);
    expect(issues({ make: "Toyota" }, null, "x")).toEqual(["?:schema", "?:schema", "?:schema"]);
    const [issue] = validateProfiles([profile({ actions: { LOCK: lockAction({ steps: [] }) } })]);
    expect(issue?.message.includes("actions.LOCK.steps")).toBe(true);
  });

  it("finds duplicate profile ids", () => {
    expect(issues(profile(), profile())).toEqual(["test-prius:duplicate_id"]);
  });

  it("finds duplicate ECU names and signal ids", () => {
    expect(
      issues(profile({ ecus: [ecu(), ecu({ tx: 0x7e1, rx: 0x7e9 })], signals: [], actions: {} })),
    ).toEqual(["test-prius:duplicate_ecu"]);
    expect(issues(profile({ signals: [signal(), signal()] }))).toEqual(["test-prius:duplicate_signal"]);
  });

  it("signals and action steps must reference existing ECUs", () => {
    expect(issues(profile({ signals: [signal({ ecu: "abs" })] }))).toEqual(["test-prius:unknown_ecu"]);
    const step = { ecu: "abs", request: "2F900000", verified: false, evidence: [] };
    expect(issues(profile({ actions: { LOCK: lockAction({ verified: false, steps: [step] }) } }))).toEqual([
      "test-prius:unknown_ecu",
    ]);
  });

  it("tx/rx must both be 11-bit or both 29-bit, and differ", () => {
    expect(issues(profile({ ecus: [ecu({ tx: 0x7e0, rx: 0x18daf110 })], signals: [], actions: {} }))).toEqual(
      ["test-prius:can_id_width"],
    );
    expect(issues(profile({ ecus: [ecu({ tx: 0x7e0, rx: 0x7e0 })], signals: [], actions: {} }))).toEqual([
      "test-prius:tx_equals_rx",
    ]);
  });

  it("signals may only use read services", () => {
    for (const request of ["0105", "0902", "2181", "22F190", "1A90"]) {
      expect(issues(profile({ signals: [signal({ request })] }))).toEqual([]);
    }
    for (const request of ["2EF190", "2F900003", "3101FF00", "1001", "2701", "04", "14FFFFFF"]) {
      expect(issues(profile({ signals: [signal({ request })] }))).toEqual(["test-prius:signal_not_read"]);
    }
  });

  it("actions must be whitelisted commands", () => {
    expect(issues(profile({ actions: { HONK: lockAction() } }))).toEqual(["test-prius:unknown_action"]);
  });

  it("actions must declare the SECURITY §2 interlocks", () => {
    expect(issues(profile({ actions: { LOCK: lockAction({ preconditions: [] }) } }))).toEqual([
      "test-prius:missing_precondition",
    ]);
    const start = lockAction({ verified: false, steps: [], preconditions: ["speed_zero", "doors_closed"] });
    const [issue] = validateProfiles([profile({ actions: { ENGINE_START: start } })]);
    expect(issue?.rule).toBe("missing_precondition");
    expect(issue?.message.includes("battery_ok, garage_warning_ack")).toBe(true);
  });

  it("action steps may only use the allowed action services", () => {
    const step = (request: string) => ({
      ecu: "body",
      request,
      expect: "50",
      verified: true,
      evidence: [TRACE],
    });
    for (const request of ["1003", "2F900000", "3001FF", "31010203", "3B0101"]) {
      expect(issues(profile({ actions: { LOCK: lockAction({ steps: [step(request)] }) } }))).toEqual([]);
    }
    for (const request of [
      "1101",
      "14FFFFFF",
      "2701",
      "34004400",
      "3601",
      "3D140000",
      "2EF19001",
      "22F190",
      "3101FF00",
      "3101FF01",
    ]) {
      expect(issues(profile({ actions: { LOCK: lockAction({ steps: [step(request)] }) } }))).toEqual([
        "test-prius:step_service",
      ]);
    }
  });

  it("a 0x2F takeover must be handed back later in the same action (returnControlToECU)", () => {
    const step = (request: string, ecu = "body") => ({
      ecu,
      request,
      expect: "6F9000",
      verified: true,
      evidence: [TRACE],
    });
    const ok = [step("2F900003"), step("2F900000")];
    expect(issues(profile({ actions: { LOCK: lockAction({ steps: ok }) } }))).toEqual([]);
    for (const steps of [
      [step("2F900003")],
      [step("2F900000"), step("2F900003")], // handed back before, not after
      [step("2F900003"), step("2F900100")], // another DID
    ]) {
      expect(issues(profile({ actions: { LOCK: lockAction({ steps }) } }))).toEqual([
        "test-prius:io_control_not_returned",
      ]);
    }
  });

  it("action step requests must carry an identifier", () => {
    for (const request of ["2F", "10", "2F9000", "3101FF", "3001", "3B01"]) {
      const step = { ecu: "body", request, expect: "50", verified: true, evidence: [TRACE] };
      expect(issues(profile({ actions: { LOCK: lockAction({ steps: [step] }) } }))).toEqual([
        "test-prius:step_request",
      ]);
    }
  });

  it("verified steps (or steps of a verified action) need expect", () => {
    const step = { ecu: "body", request: "2F900000", verified: true, evidence: [TRACE] };
    expect(issues(profile({ actions: { LOCK: lockAction({ steps: [step] }) } }))).toEqual([
      "test-prius:missing_expect",
    ]);
    const draft = { ecu: "body", request: "2F900000", verified: false, evidence: [] };
    expect(issues(profile({ actions: { LOCK: lockAction({ verified: false, steps: [draft] }) } }))).toEqual(
      [],
    );
  });
});

describe("validateProfileFiles", () => {
  it("expects profiles/<make>/<id>.yaml", () => {
    expect(validateProfileFiles([{ path: "toyota/test-prius.yaml", data: profile() }])).toEqual([]);
    expect(validateProfileFiles([{ path: "toyota/test-prius.yml", data: profile() }])).toEqual([]);
    const bad = validateProfileFiles([
      { path: "toyota/other.yaml", data: profile() },
      { path: "test-aqua.yaml", data: profile({ id: "test-aqua" }) },
    ]);
    expect(bad.map((i) => `${i.profile}:${i.rule}`)).toEqual([
      "test-prius:file_layout",
      "test-aqua:file_layout",
    ]);
  });

  it("still runs the profile rules", () => {
    const files = [
      { path: "toyota/test-prius.yaml", data: profile() },
      { path: "toyota/test-prius.yaml", data: profile() },
    ];
    expect(validateProfileFiles(files).map((i) => i.rule)).toEqual(["duplicate_id"]);
  });

  it("makeDir turns a make into a directory name", () => {
    expect(makeDir("Toyota")).toBe("toyota");
    expect(makeDir(" Land Rover ")).toBe("land-rover");
    expect(makeDir("Mercedes-Benz")).toBe("mercedes-benz");
  });
});
