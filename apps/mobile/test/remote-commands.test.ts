import { COMMAND_CODES } from "@obda/protocol";
import { describe, expect, it } from "vitest";
import {
  type AvailabilityInput,
  COMMAND_INFO,
  type CommandCode,
  REMOTE_START_WINDOW_MS,
  commandAvailability,
  learnFromOutcome,
  needsStepUp,
  normalizeReasonCode,
} from "../src/remote/commands";
import { historyFacts } from "../src/remote/remote-store";
import { T0, commandView } from "./remote-fixtures";

function input(overrides: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    deviceStatus: "active",
    locationConsent: true,
    busy: false,
    stepUp: "ready",
    remoteStart: "unknown",
    unsupported: new Set<CommandCode>(),
    lastRemoteStartAt: null,
    telemetry: null,
    now: T0,
    ...overrides,
  };
}

function byCode(list: ReturnType<typeof commandAvailability>, code: CommandCode) {
  const found = list.find((c) => c.code === code);
  if (!found) throw new Error(code);
  return found;
}

describe("command catalogue", () => {
  it("covers exactly the protocol whitelist, in spec order", () => {
    expect(COMMAND_INFO.map((c) => c.code)).toEqual([...COMMAND_CODES]);
  });

  it("asks for a step-up before UNLOCK, ENGINE_START and ENGINE_STOP only", () => {
    expect(COMMAND_CODES.filter((c) => needsStepUp(c))).toEqual(["UNLOCK", "ENGINE_START", "ENGINE_STOP"]);
  });
});

describe("commandAvailability", () => {
  it("the web build offers view and LOCK, never UNLOCK or the engine", () => {
    const list = commandAvailability(input({ webClient: true, lastRemoteStartAt: T0 - 60_000 }));
    for (const code of ["UNLOCK", "ENGINE_START", "ENGINE_STOP"] as const) {
      expect(byCode(list, code).enabled).toBe(false);
      expect(byCode(list, code).disabledReason).toBe("web_client");
    }
    for (const code of ["STATUS", "LOCATE", "LOCK"] as const) expect(byCode(list, code).enabled).toBe(true);
  });

  it("shows a shared car only the commands its share allows", () => {
    const viewer = commandAvailability(input({ allowed: new Set<CommandCode>(["STATUS", "LOCATE"]) }));
    expect(viewer.filter((c) => c.visible).map((c) => c.code)).toEqual(["STATUS", "LOCATE"]);
    const driver = commandAvailability(
      input({
        allowed: new Set<CommandCode>(["STATUS", "LOCATE", "LOCK", "UNLOCK", "MIRROR_FOLD", "MIRROR_UNFOLD"]),
        lastRemoteStartAt: T0 - 1000,
      }),
    );
    expect(byCode(driver, "ENGINE_START").visible).toBe(false);
    expect(byCode(driver, "ENGINE_STOP").visible).toBe(false);
  });

  it("offers every command but ENGINE_STOP on an active device", () => {
    const list = commandAvailability(input());
    expect(list.filter((c) => c.visible).map((c) => c.code)).toEqual([
      "STATUS",
      "LOCATE",
      "LOCK",
      "UNLOCK",
      "MIRROR_FOLD",
      "MIRROR_UNFOLD",
      "ENGINE_START",
    ]);
    expect(list.filter((c) => c.visible).every((c) => c.enabled)).toBe(true);
  });

  it("shows ENGINE_STOP only within 15 minutes of a remote start", () => {
    const recent = commandAvailability(input({ lastRemoteStartAt: T0 - 5 * 60_000 }));
    expect(byCode(recent, "ENGINE_STOP")).toMatchObject({ visible: true, enabled: true });
    const old = commandAvailability(input({ lastRemoteStartAt: T0 - REMOTE_START_WINDOW_MS - 1 }));
    expect(byCode(old, "ENGINE_STOP").visible).toBe(false);
    // A start time far in the future (wrong clock) does not count.
    const future = commandAvailability(input({ lastRemoteStartAt: T0 + 10 * 60_000 }));
    expect(byCode(future, "ENGINE_STOP").visible).toBe(false);
  });

  it("disables ENGINE_* with an explanation when the device has no remote-start module", () => {
    const list = commandAvailability(input({ remoteStart: "absent", lastRemoteStartAt: T0 - 60_000 }));
    expect(byCode(list, "ENGINE_START")).toMatchObject({
      visible: true,
      enabled: false,
      disabledReason: "no_remote_start_module",
    });
    expect(byCode(list, "ENGINE_STOP").visible).toBe(false);
    expect(byCode(list, "LOCK").enabled).toBe(true);
  });

  it("disables commands the device rejected as unsupported", () => {
    const list = commandAvailability(input({ unsupported: new Set<CommandCode>(["LOCK", "UNLOCK"]) }));
    expect(byCode(list, "LOCK")).toMatchObject({ enabled: false, disabledReason: "unsupported" });
    expect(byCode(list, "UNLOCK").disabledReason).toBe("unsupported");
    expect(byCode(list, "STATUS").enabled).toBe(true);
  });

  it("refuses step-up commands when the phone has no biometrics or PIN", () => {
    const list = commandAvailability(input({ stepUp: "not_enrolled" }));
    for (const code of ["UNLOCK", "ENGINE_START"] as const) {
      expect(byCode(list, code)).toMatchObject({ enabled: false, disabledReason: "step_up_not_enrolled" });
    }
    expect(byCode(list, "LOCK").enabled).toBe(true);
    expect(byCode(commandAvailability(input({ stepUp: "unavailable" })), "UNLOCK").disabledReason).toBe(
      "step_up_unavailable",
    );
    expect(byCode(commandAvailability(input({ stepUp: "checking" })), "UNLOCK").enabled).toBe(false);
  });

  it("disables everything for an inactive device and while a command runs", () => {
    for (const c of commandAvailability(input({ deviceStatus: "suspended" }))) {
      expect(c.enabled).toBe(false);
      expect(c.disabledReason).toBe("device_inactive");
    }
    expect(commandAvailability(input({ busy: true })).every((c) => !c.enabled)).toBe(true);
  });

  it("warns about the garage, unlocking, missing location consent and a moving car", () => {
    const list = commandAvailability(
      input({ locationConsent: false, telemetry: { at: T0 - 30_000, speedKmh: 40, motion: true } }),
    );
    expect(byCode(list, "ENGINE_START").warnings).toEqual(["garage", "moving"]);
    expect(byCode(list, "UNLOCK").warnings).toEqual(["unlock", "moving"]);
    expect(byCode(list, "LOCATE").warnings).toEqual(["no_location_consent"]);
    expect(byCode(list, "STATUS").warnings).toEqual([]);
    // Stale telemetry is not used.
    const stale = commandAvailability(
      input({ telemetry: { at: T0 - 10 * 60_000, speedKmh: 40, motion: null } }),
    );
    expect(byCode(stale, "LOCK").warnings).toEqual([]);
  });
});

describe("learning from outcomes", () => {
  it("learns a missing remote-start module and unsupported commands, nothing from interlocks", () => {
    expect(learnFromOutcome("ENGINE_START", "rejected", "NO_REMOTE_START_MODULE")).toEqual({
      remoteStartAbsent: true,
      unsupported: false,
    });
    expect(learnFromOutcome("LOCK", "rejected", "unsupported_profile")).toEqual({
      remoteStartAbsent: false,
      unsupported: true,
    });
    expect(learnFromOutcome("LOCK", "rejected", "SPEED_UNKNOWN").unsupported).toBe(false);
    expect(learnFromOutcome("LOCK", "succeeded", "UNSUPPORTED_PROFILE").unsupported).toBe(false);
  });

  it("normalizes reason codes and drops odd ones", () => {
    expect(normalizeReasonCode(" speed_unknown ")).toBe("SPEED_UNKNOWN");
    expect(normalizeReasonCode("<script>")).toBeNull();
    expect(normalizeReasonCode(null)).toBeNull();
    expect(normalizeReasonCode("X".repeat(41))).toBeNull();
  });

  it("reads the newest successful start/stop and unsupported commands from the history", () => {
    const facts = historyFacts([
      commandView({
        commandId: "a",
        command: "ENGINE_START",
        status: "succeeded",
        createdAt: T0,
        updatedAt: T0 + 5,
      }),
      commandView({ commandId: "b", command: "LOCK", status: "rejected", reason: "UNSUPPORTED_PROFILE" }),
      commandView({ commandId: "c", command: "ENGINE_STOP", status: "succeeded", createdAt: T0 - 1000 }),
    ]);
    expect(facts).toEqual({ lastRemoteStartAt: T0 + 5, remoteStartAbsent: false, unsupported: ["LOCK"] });
    const stopped = historyFacts([
      commandView({ commandId: "a", command: "ENGINE_START", status: "succeeded", createdAt: T0 - 1000 }),
      commandView({ commandId: "c", command: "ENGINE_STOP", status: "succeeded", createdAt: T0 }),
      commandView({
        commandId: "d",
        command: "ENGINE_START",
        status: "rejected",
        reason: "NO_REMOTE_START_MODULE",
      }),
    ]);
    expect(stopped.lastRemoteStartAt).toBeNull();
    expect(stopped.remoteStartAbsent).toBe(true);
  });
});
