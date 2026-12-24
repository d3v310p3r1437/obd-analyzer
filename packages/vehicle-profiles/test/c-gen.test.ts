import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  C_LIMITS,
  ProfileCGenError,
  buildProfilesJson,
  cActionRequestAllowed,
  cIdentifier,
  cString,
  generateProfilesC,
  type Action,
  type VehicleProfile,
} from "../src/index.js";
import {
  PROFILE_C_SETS,
  REPO_ROOT,
  renderProfileCSet,
  sha256Hex,
  staleProfileCFiles,
} from "../src/node/profiles-c.js";
import { TRACE, ecu, lockAction, profile, signal } from "./fixtures.js";

const opts = { setName: "obda_test_set", sourceLabel: "test", sha256: sha256Hex };

function gen(profiles: readonly unknown[]) {
  return generateProfilesC(profiles, opts);
}

function step(request: string, expect: string, ecuName = "body") {
  return { ecu: ecuName, request, expect, verified: true, evidence: [TRACE] };
}

function withAction(name: string, action: Action, overrides: Partial<VehicleProfile> = {}): VehicleProfile {
  return profile({ actions: { [name]: action }, ...overrides });
}

describe("committed firmware/profiles/ files", () => {
  it("match a fresh render of every set (golden output; CI fails on drift)", async () => {
    expect(await staleProfileCFiles()).toEqual([]);
  });

  it("fixture set: golden output from test/fixtures/c-gen", async () => {
    const set = PROFILE_C_SETS.find((s) => s.setName === "obda_profiles_fixture");
    if (!set) throw new Error("fixture set missing");
    const rendered = await renderProfileCSet(set);
    for (const file of rendered.files) {
      expect(await readFile(join(REPO_ROOT, file.path), "utf8")).toBe(file.content);
    }
    expect(rendered.omitted.map((o) => o.item)).toEqual([
      "ecu guess",
      "action MIRROR_FOLD",
      "action ENGINE_START",
      "signal hood_closed",
      "signal doors_closed",
    ]);
  });

  it("every set writes only under firmware/profiles/", () => {
    for (const set of PROFILE_C_SETS) expect(set.outDir.startsWith("firmware/profiles")).toBe(true);
  });

  it("refuses an output directory outside firmware/profiles/", async () => {
    const base = { setName: "obda_x", sourceDir: "packages/vehicle-profiles/profiles" };
    await expect(renderProfileCSet({ ...base, outDir: "firmware/components/cmd" })).rejects.toThrow(
      /firmware\/profiles/,
    );
    await expect(renderProfileCSet({ ...base, outDir: "firmware/profiles/../main" })).rejects.toThrow();
    await expect(renderProfileCSet({ ...base, outDir: "firmware/profilesx" })).rejects.toThrow();
  });
});

describe("generateProfilesC", () => {
  it("emits a verified action with its steps, ECU and interlocks", () => {
    const out = gen([profile()]);
    expect(out.source).toContain("[OBDA_CMD_LOCK] =");
    expect(out.source).toContain(
      "static const uint8_t k_test_prius_lock_0_req[] = {0x2Fu, 0x90u, 0x00u, 0x03u};",
    );
    expect(out.source).toContain("static const uint8_t k_test_prius_lock_0_exp[] = {0x6Fu, 0x90u, 0x00u};");
    expect(out.source).toContain(".preconditions = OBDA_PRECOND_SPEED_ZERO,");
    expect(out.source).toContain(".wake = {.method = OBDA_WAKE_NONE},");
    expect(out.header).toContain("extern const obda_profile_t obda_test_set_test_prius;");
    expect(out.header).toContain("#define OBDA_TEST_SET_COUNT 1u");
  });

  it("never emits unverified actions, steps, ECUs or wake frames (rule 7)", () => {
    // fixtures.profile(): UNLOCK is unverified, hybrid_battery ECU is unverified.
    const out = gen([profile()]);
    expect(out.source).not.toContain("OBDA_CMD_UNLOCK");
    expect(out.source).not.toContain("unlock_steps");
    expect(out.source).not.toMatch(/\.name = "hybrid_battery"/);
    expect(
      out.omitted.find((o) => o.profile === "test-prius" && o.item === "action UNLOCK")?.reasons,
    ).toContain('action "UNLOCK" is not verified');

    const stepOnUnverifiedEcu = gen([
      withAction("LOCK", lockAction({ steps: [step("2F900000", "6F9000", "hybrid_battery")] })),
    ]);
    expect(stepOnUnverifiedEcu.source).not.toContain("OBDA_CMD_LOCK");
    expect(stepOnUnverifiedEcu.omitted.find((o) => o.item === "action LOCK")?.reasons).toEqual([
      'action "LOCK" step 0: ECU "hybrid_battery" is not verified',
    ]);

    const unverifiedWake = lockAction({
      wake: { method: "can_frame", id: 0x5a0, data: "01", verified: false, evidence: [] },
      verified: false,
    });
    const wakeOut = gen([withAction("LOCK", unverifiedWake)]);
    expect(wakeOut.source).not.toContain("OBDA_WAKE_CAN_FRAME");
    expect(wakeOut.source).not.toContain("0x5A0u");
  });

  it("refuses input that misses an interlock or an expect (validation runs first)", () => {
    expect(() => gen([withAction("LOCK", lockAction({ preconditions: [] }))])).toThrow(ProfileCGenError);
    const noExpect = lockAction({
      steps: [{ ecu: "body", request: "2F900000", verified: true, evidence: [TRACE] }],
    });
    expect(() => gen([withAction("LOCK", noExpect)])).toThrow(/missing_expect/);
  });

  it("refuses verified data the firmware would refuse (bounds and services of cmd_plan.c)", () => {
    const nine = Array.from({ length: C_LIMITS.maxSteps + 1 }, () => step("2F900000", "6F9000"));
    expect(() => gen([withAction("LOCK", lockAction({ steps: nine }))])).toThrow(/9 steps/);

    const programmingSession = lockAction({ steps: [step("1002", "5002"), step("2F900000", "6F9000")] });
    expect(() => gen([withAction("LOCK", programmingSession)])).toThrow(/obda_action_request_allowed/);

    const longSession = lockAction({ steps: [step("100300", "5003")] });
    expect(() => gen([withAction("LOCK", longSession)])).toThrow(/obda_action_request_allowed/);

    const manyEcus = Array.from({ length: C_LIMITS.maxEcus + 1 }, (_, i) =>
      ecu({ name: `e${i}`, tx: 0x18da0000 + i * 2, rx: 0x18da0001 + i * 2 }),
    );
    const tooManyEcus = profile({
      ecus: [...manyEcus, ecu({ name: "body", tx: 0x750, rx: 0x758 })],
      signals: [],
    });
    expect(() => gen([tooManyEcus])).toThrow(/verified ECUs/);

    const manyWmi = Array.from({ length: C_LIMITS.maxMatchEntries + 1 }, (_, i) =>
      `T${i.toString(36).toUpperCase().padStart(2, "0")}`.replace(/[IOQ]/g, "Z"),
    );
    expect(() => gen([profile({ match: { vin_wmi: manyWmi, calid_prefix: [] } })])).toThrow(/match entries/);
  });

  it("matches obda_action_request_allowed", () => {
    expect(cActionRequestAllowed([0x2f, 0x90, 0x00, 0x03])).toBe(true);
    expect(cActionRequestAllowed([0x2f, 0x90, 0x00])).toBe(false);
    expect(cActionRequestAllowed([0x31, 0x01, 0x02, 0x03])).toBe(true);
    expect(cActionRequestAllowed([0x31, 0x01, 0xff, 0x00])).toBe(false); // eraseMemory
    expect(cActionRequestAllowed([0x31, 0x01, 0xff, 0x01])).toBe(false); // checkProgrammingDependencies
    expect(cActionRequestAllowed([0x31, 0x01, 0xff, 0x02])).toBe(true);
    expect(cActionRequestAllowed([0x30, 0x10, 0x07])).toBe(true);
    expect(cActionRequestAllowed([0x3b, 0x10])).toBe(false);
    for (const s of [0x01, 0x03, 0x81, 0x83]) expect(cActionRequestAllowed([0x10, s])).toBe(true);
    for (const s of [0x02, 0x82, 0x40]) expect(cActionRequestAllowed([0x10, s])).toBe(false);
    expect(cActionRequestAllowed([0x11, 0x01])).toBe(false);
    expect(cActionRequestAllowed([0x27, 0x01])).toBe(false);
    expect(cActionRequestAllowed([])).toBe(false);
    expect(cActionRequestAllowed(Array.from({ length: 65 }, () => 0x2f))).toBe(false);
  });

  it("sets capabilities only from verified interlock signals on verified ECUs", () => {
    const gear = signal({
      id: "gear_park",
      request: "22F010",
      decode: { type: "bits", offset: 3, bit: 1 },
      verified: true,
      evidence: [TRACE],
    });
    const out = gen([profile({ signals: [gear] })]);
    expect(out.source).toContain(".caps = OBDA_PROFILE_CAP_GEAR,");
    expect(out.source).toContain(".kind = OBDA_SIGNAL_GEAR_PARK");
    expect(out.source).toContain(".bit = 1u, .decode = OBDA_SIGNAL_DECODE_FLAG_BIT");

    const unverified = gen([profile({ signals: [{ ...gear, verified: false, evidence: [] }] })]);
    expect(unverified.source).toContain(".caps = 0u,");
    expect(unverified.source).not.toContain("OBDA_SIGNAL_GEAR_PARK");

    const onUnverifiedEcu = gen([profile({ signals: [{ ...gear, ecu: "hybrid_battery" }] })]);
    expect(onUnverifiedEcu.source).toContain(".caps = 0u,");

    const wideField = gen([
      profile({ signals: [{ ...gear, decode: { type: "bits", offset: 3, bit: 0, length: 2 } }] }),
    ]);
    expect(wideField.source).not.toContain("OBDA_SIGNAL_GEAR_PARK");

    const scaledSpeed = signal({
      id: "vehicle_speed",
      request: "010D",
      decode: { type: "u8", offset: 2, scale: 0.5 },
      verified: true,
      evidence: [TRACE],
    });
    const speed = gen([profile({ signals: [scaledSpeed] })]);
    expect(speed.source).not.toContain("OBDA_SIGNAL_VEHICLE_SPEED");
    expect(speed.omitted.find((o) => o.item === "signal vehicle_speed")?.reasons[0]).toMatch(/u8/);

    // `locked` (STATUS only) is a flag like the interlock states and sets no capability.
    const locked = gen([profile({ signals: [{ ...gear, id: "locked" }] })]);
    expect(locked.source).toContain(".kind = OBDA_SIGNAL_LOCKED");
    expect(locked.source).toContain(".caps = 0u,");

    // Non-interlock signals are never emitted, verified or not.
    const other = gen([profile({ signals: [signal({ verified: true, evidence: [TRACE] })] })]);
    expect(other.source).not.toContain("coolant_temp");
  });

  it("emits match data without any full VIN and escapes strings", () => {
    const out = gen([profile({ match: { vin_wmi: ["JTD"], calid_prefix: ['A"\\?B'] } })]);
    expect(out.source).toContain('static const char *const k_test_prius_vin_wmi[] = {"JTD"};');
    expect(out.source).toContain('static const char *const k_test_prius_calid_prefix[] = {"A\\"\\\\\\?B"};');
  });

  it("is deterministic and independent of input order", () => {
    const a = profile({ id: "test-a" });
    const b = profile({ id: "test-b", match: { vin_wmi: ["JTN"], calid_prefix: [] } });
    const first = gen([a, b]);
    const second = gen([b, a]);
    expect(second).toEqual(first);
    expect(first.source).not.toMatch(/20\d\d-\d\d-\d\d/); // no timestamps
    expect(first.source.indexOf("profile test-a")).toBeLessThan(first.source.indexOf("profile test-b"));
  });

  it("puts the bundle's content hash in the banner", () => {
    const out = gen([profile()]);
    const hash = sha256Hex(buildProfilesJson([profile()], ""));
    expect(out.sourceSha256).toBe(hash);
    expect(out.header).toContain(`Source sha256: ${hash}`);
    expect(out.header).toContain(`#define OBDA_TEST_SET_SOURCE_SHA256 "${hash}"`);
    expect(out.source.startsWith("/*\n * GENERATED FILE - DO NOT EDIT.")).toBe(true);
  });

  it("renders an empty set with a terminating entry", () => {
    const out = gen([]);
    expect(out.header).toContain("#define OBDA_TEST_SET_COUNT 0u");
    expect(out.source).toContain(
      "const obda_profile_entry_t obda_test_set[OBDA_TEST_SET_COUNT + 1u] = {\n    {.profile = NULL},\n};",
    );
  });

  it("refuses invalid input and bad set names", () => {
    expect(() => gen([{ id: "x" }])).toThrow(ProfileCGenError);
    expect(() => gen([profile(), profile()])).toThrow(/duplicate_id/);
    expect(() => generateProfilesC([], { ...opts, setName: "Bad-Name" })).toThrow(/set name/);
    expect(() => generateProfilesC([], { ...opts, setName: "x; int y" })).toThrow(/set name/);
  });
});

describe("C helpers", () => {
  it("cIdentifier maps slugs and refuses anything else", () => {
    expect(cIdentifier("toyota-prius-zvw30")).toBe("toyota_prius_zvw30");
    expect(() => cIdentifier("a b")).toThrow(ProfileCGenError);
    expect(() => cIdentifier("1abc")).toThrow(ProfileCGenError);
    expect(() => cIdentifier("a*/b")).toThrow(ProfileCGenError);
    expect(() => cIdentifier("a".repeat(C_LIMITS.maxIdentifier + 1))).toThrow(/longer/);
  });

  it("cString escapes quotes, backslashes and trigraph marks and refuses non-ASCII", () => {
    expect(cString("TST")).toBe('"TST"');
    expect(cString('a"b')).toBe('"a\\"b"');
    expect(cString("a\\b")).toBe('"a\\\\b"');
    expect(cString("??=")).toBe('"\\?\\?="');
    expect(() => cString("a\nb")).toThrow(ProfileCGenError);
    expect(() => cString("ä")).toThrow(ProfileCGenError);
  });
});
