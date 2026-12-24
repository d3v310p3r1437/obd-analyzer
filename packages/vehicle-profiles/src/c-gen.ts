// YAML → C generator for the firmware (firmware/profiles/, docs/specs/vehicle-profile.md "C гаралт").
// SECURITY-REVIEW: this decides what the device may execute.
//
// Only data the device may act on is emitted (CLAUDE.md rule 7):
//   - actions that pass `actionWriteEligibility` (verified action, steps, step ECUs and wake frame, interlocks,
//     allowed step services, `expect` on every step) AND every check `obda_cmd_plan_build` (cmd_plan.c) makes
//     again on the device; a verified action the firmware would refuse is a build error, never emitted;
//   - interlock signals (well-known ids in INTERLOCK_SIGNALS) whose signal and ECU are both verified and whose
//     decode the firmware can read; they set OBDA_PROFILE_CAP_GEAR / OBDA_PROFILE_CAP_HOOD;
//   - verified ECUs only.
// Everything else is left out (listed in a comment and in `omitted`). Output is deterministic: profiles sorted by
// id, actions in ACTION_NAMES order, no timestamps. Pure (no Node APIs): the caller passes the sha256 function.

import { z } from "zod";
import {
  ACTION_NAMES,
  MAX_CAN_ID_11,
  MAX_CAN_ID_29,
  PRECONDITIONS,
  canIdBits,
  vehicleProfileSchema,
  type ActionName,
  type Ecu,
  type Precondition,
  type Signal,
  type VehicleProfile,
} from "./schema.js";
import { buildProfilesJson } from "./build.js";
import { actionWriteEligibility, signalWriteEligibility } from "./trust.js";
import { ioControlNotReturned, validateProfiles } from "./validate.js";

/** Limits from firmware/components/cmd/include/obda_profile.h and obda_cmd_plan.h. Keep in step. */
export const C_LIMITS = {
  /** OBDA_PLAN_MAX_STEPS */
  maxSteps: 8,
  /** OBDA_PROFILE_MAX_REQUEST (request and expect) */
  maxRequestBytes: 64,
  /** OBDA_PROFILE_MAX_DELAY_MS */
  maxDelayMs: 10_000,
  /** obda_profile_step_t.ecu and ecu_count are uint8_t */
  maxEcus: 255,
  /** uint8_t counts in obda_profile_entry_t */
  maxMatchEntries: 255,
  /** obda_profile_signal_t.offset is uint16_t; the schema caps offsets at 4094 */
  maxSignalOffset: 0xffff,
  /** C99/C11 significant characters of an internal identifier */
  maxIdentifier: 63,
} as const;

/** Interlock conditions → OBDA_PRECOND_* (obda_profile.h), same order as PRECONDITIONS. */
const PRECOND_MACRO: Readonly<Record<Precondition, string>> = {
  speed_zero: "OBDA_PRECOND_SPEED_ZERO",
  engine_off_or_ignition_off: "OBDA_PRECOND_ENGINE_OFF_OR_IGNITION_OFF",
  gear_park: "OBDA_PRECOND_GEAR_PARK",
  doors_closed: "OBDA_PRECOND_DOORS_CLOSED",
  hood_closed: "OBDA_PRECOND_HOOD_CLOSED",
  battery_ok: "OBDA_PRECOND_BATTERY_OK",
  garage_warning_ack: "OBDA_PRECOND_GARAGE_WARNING_ACK",
  remote_started: "OBDA_PRECOND_REMOTE_STARTED",
};

/**
 * Well-known signal ids the device may read for an interlock or for the STATUS reply (`locked`). `flag`: a `bits`
 * field of length 1 where 1 means the named state (selector in P, hood closed, every door closed, ignition on,
 * locked). `kmh`: `u8` in km/h without
 * scale/bias (like OBD-II PID 0D). Any other decode is left out (the firmware then treats the state as unknown).
 */
export const INTERLOCK_SIGNALS = {
  gear_park: { kind: "OBDA_SIGNAL_GEAR_PARK", decode: "flag", cap: "OBDA_PROFILE_CAP_GEAR" },
  hood_closed: { kind: "OBDA_SIGNAL_HOOD_CLOSED", decode: "flag", cap: "OBDA_PROFILE_CAP_HOOD" },
  doors_closed: { kind: "OBDA_SIGNAL_DOORS_CLOSED", decode: "flag", cap: undefined },
  ignition_on: { kind: "OBDA_SIGNAL_IGNITION_ON", decode: "flag", cap: undefined },
  vehicle_speed: { kind: "OBDA_SIGNAL_VEHICLE_SPEED", decode: "kmh", cap: undefined },
  locked: { kind: "OBDA_SIGNAL_LOCKED", decode: "flag", cap: undefined },
} as const;

type InterlockSignalId = keyof typeof INTERLOCK_SIGNALS;

function isInterlockSignalId(id: string): id is InterlockSignalId {
  return Object.hasOwn(INTERLOCK_SIGNALS, id);
}

export class ProfileCGenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileCGenError";
  }
}

export interface OmittedItem {
  profile: string;
  /** `action LOCK`, `signal gear_park` or `ecu guess`. */
  item: string;
  reasons: string[];
}

export interface ProfileCOptions {
  /** Base name of the generated files and symbols, e.g. `obda_profiles` → obda_profiles.h/.c. */
  setName: string;
  /** Where the YAML came from, for the banner (repo-relative path). */
  sourceLabel: string;
  /** Lower-case hex sha256 of a UTF-8 string (node:crypto in scripts and tests). */
  sha256: (text: string) => string;
}

export interface ProfileCOutput {
  /** Contents of `<setName>.h`. */
  header: string;
  /** Contents of `<setName>.c`. */
  source: string;
  /** sha256 of `buildProfilesJson(profiles, "")` (the bundle's content hash, full length). */
  sourceSha256: string;
  omitted: OmittedItem[];
}

const SET_NAME_RE = /^[a-z][a-z0-9_]*$/;
const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A C identifier from a profile id or name: `-` → `_`; anything else outside [A-Za-z0-9_] is refused. */
export function cIdentifier(name: string): string {
  const ident = name.replace(/-/g, "_");
  if (!C_IDENT_RE.test(ident)) throw new ProfileCGenError(`"${name}" cannot be a C identifier`);
  if (ident.length > C_LIMITS.maxIdentifier) {
    throw new ProfileCGenError(
      `"${name}" is longer than ${C_LIMITS.maxIdentifier} characters as a C identifier`,
    );
  }
  return ident;
}

/** A C string literal (quotes included). Printable ASCII only; `"`, `\` and `?` (trigraphs) are escaped. */
export function cString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch.length !== 1 || code < 0x20 || code > 0x7e) {
      throw new ProfileCGenError(`string ${JSON.stringify(text)} has a character outside printable ASCII`);
    }
    out += ch === '"' || ch === "\\" || ch === "?" ? `\\${ch}` : ch;
  }
  return `${out}"`;
}

/** Text for inside a C block comment: printable ASCII, no comment terminators. */
function commentText(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/\*\//g, "* /")
    .replace(/\/\*/g, "/ *");
}

function hexBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function cByte(b: number): string {
  return `0x${b.toString(16).toUpperCase().padStart(2, "0")}u`;
}

function cHex32(n: number): string {
  return `0x${n.toString(16).toUpperCase()}u`;
}

function isExtended(id: number): boolean {
  return canIdBits(id) === 29;
}

function canIdFits(id: number, extended: boolean): boolean {
  return Number.isInteger(id) && id >= 0 && id <= (extended ? MAX_CAN_ID_29 : MAX_CAN_ID_11);
}

/** obda_action_request_allowed (cmd_profile.c): stricter than the TS validator for 0x10. */
export function cActionRequestAllowed(request: readonly number[]): boolean {
  const len = request.length;
  if (len === 0 || len > C_LIMITS.maxRequestBytes) return false;
  switch (request[0]) {
    case 0x2f:
      return len >= 4;
    case 0x31:
      // 0xFF00 eraseMemory / 0xFF01 checkProgrammingDependencies: never (cmd_profile.c)
      return len >= 4 && !(request[2] === 0xff && (request[3] === 0x00 || request[3] === 0x01));
    case 0x30:
    case 0x3b:
      return len >= 3;
    case 0x10:
      return len === 2 && [0x01, 0x03, 0x81, 0x83].includes(request[1] ?? -1);
    default:
      return false;
  }
}

interface EmittedStep {
  ecu: number;
  request: number[];
  expect: number[];
  delayMs: number;
}

interface EmittedAction {
  name: ActionName;
  preconditions: Precondition[];
  wake: { id: number; extended: boolean; data: number[] } | undefined;
  steps: EmittedStep[];
}

interface EmittedSignal {
  id: InterlockSignalId;
  ecu: number;
  request: number[];
  offset: number;
  bit: number;
}

interface EmittedProfile {
  profile: VehicleProfile;
  ident: string;
  ecus: Ecu[];
  actions: EmittedAction[];
  signals: EmittedSignal[];
  sha256: string;
}

/** Checks a verified, TS-eligible action again with the device's rules (obda_cmd_plan_build). Throws. */
function emitAction(
  p: VehicleProfile,
  name: ActionName,
  ecuIndex: ReadonlyMap<string, number>,
): EmittedAction {
  const action = p.actions[name];
  if (!action) throw new ProfileCGenError(`${p.id}: action ${name} is missing`);
  const where = `${p.id}: action ${name}`;
  const fail = (msg: string): never => {
    throw new ProfileCGenError(`${where} is verified but the firmware would refuse it: ${msg}`);
  };
  if (action.steps.length < 1 || action.steps.length > C_LIMITS.maxSteps) {
    fail(`${action.steps.length} steps (1..${C_LIMITS.maxSteps}, OBDA_PLAN_MAX_STEPS)`);
  }
  let wake: EmittedAction["wake"];
  if (action.wake.method === "can_frame") {
    const data = hexBytes(action.wake.data);
    const extended = isExtended(action.wake.id);
    if (!action.wake.verified) fail("wake frame is not verified");
    if (data.length < 1 || data.length > 8) fail(`wake frame has ${data.length} data bytes (1..8)`);
    if (!canIdFits(action.wake.id, extended)) fail(`wake frame id ${cHex32(action.wake.id)} is not a CAN id`);
    wake = { id: action.wake.id, extended, data };
  }
  const steps = action.steps.map((step, i): EmittedStep => {
    const at = `step ${i}`;
    const index = ecuIndex.get(step.ecu);
    const ecu = p.ecus.find((e) => e.name === step.ecu);
    if (index === undefined || !ecu || !ecu.verified || !step.verified) {
      return fail(`${at}: step or ECU "${step.ecu}" is not verified`);
    }
    const extended = isExtended(ecu.tx);
    if (!canIdFits(ecu.tx, extended) || !canIdFits(ecu.rx, extended) || ecu.tx === ecu.rx) {
      fail(
        `${at}: ECU "${ecu.name}" tx/rx ${cHex32(ecu.tx)}/${cHex32(ecu.rx)} are not valid for one CAN id width`,
      );
    }
    const request = hexBytes(step.request);
    if (!cActionRequestAllowed(request)) {
      fail(
        `${at}: request ${step.request} is not an allowed action service on the device (obda_action_request_allowed)`,
      );
    }
    if (!step.expect) return fail(`${at}: no expect`);
    const expect = hexBytes(step.expect);
    if (expect.length < 1 || expect.length > C_LIMITS.maxRequestBytes) {
      fail(`${at}: expect is ${expect.length} bytes (1..${C_LIMITS.maxRequestBytes})`);
    }
    const delayMs = step.delay_ms ?? 0;
    if (delayMs > C_LIMITS.maxDelayMs) fail(`${at}: delay_ms ${delayMs} > ${C_LIMITS.maxDelayMs}`);
    return { ecu: index, request, expect, delayMs };
  });
  if (ioControlNotReturned(action.steps) !== undefined) {
    fail(
      "a 0x2F step takes an output over and no later step hands it back (obda_action_io_control_returned)",
    );
  }
  const preconditions = PRECONDITIONS.filter((c) => action.preconditions.includes(c));
  return { name, preconditions, wake, steps };
}

function signalProblem(s: Signal, spec: (typeof INTERLOCK_SIGNALS)[InterlockSignalId]): string | undefined {
  const d = s.decode;
  if (spec.decode === "flag") {
    if (d.type !== "bits" || (d.length ?? 1) !== 1)
      return "decode must be `bits` with length 1 (1 = named state)";
  } else if (d.type !== "u8" || (d.scale ?? 1) !== 1 || (d.bias ?? 0) !== 0) {
    return "decode must be `u8` in km/h without scale/bias";
  }
  if (d.offset > C_LIMITS.maxSignalOffset) return `offset ${d.offset} > ${C_LIMITS.maxSignalOffset}`;
  if (s.request.length / 2 > C_LIMITS.maxRequestBytes)
    return `request longer than ${C_LIMITS.maxRequestBytes} bytes`;
  return undefined;
}

function emitProfile(
  p: VehicleProfile,
  sha256: (text: string) => string,
  omitted: OmittedItem[],
): EmittedProfile {
  const ident = cIdentifier(p.id);
  const omit = (item: string, reasons: string[]) => omitted.push({ profile: p.id, item, reasons });

  const ecus = p.ecus.filter((e) => e.verified);
  for (const e of p.ecus) if (!e.verified) omit(`ecu ${e.name}`, [`ECU "${e.name}" is not verified`]);
  if (ecus.length > C_LIMITS.maxEcus) {
    throw new ProfileCGenError(`${p.id}: ${ecus.length} verified ECUs (at most ${C_LIMITS.maxEcus})`);
  }
  const ecuIndex = new Map(ecus.map((e, i) => [e.name, i] as const));
  for (const e of ecus) cIdentifier(e.name); // names go into C strings; keep them identifier-safe

  const actions: EmittedAction[] = [];
  for (const name of ACTION_NAMES) {
    if (!Object.hasOwn(p.actions, name)) continue;
    const eligibility = actionWriteEligibility(p, name);
    if (!eligibility.ok) {
      omit(`action ${name}`, eligibility.reasons);
      continue;
    }
    actions.push(emitAction(p, name, ecuIndex));
  }

  const signals: EmittedSignal[] = [];
  for (const s of p.signals) {
    if (!isInterlockSignalId(s.id)) continue;
    const eligibility = signalWriteEligibility(p, s.id);
    const problem = signalProblem(s, INTERLOCK_SIGNALS[s.id]);
    const reasons = [
      ...(eligibility.ok ? [] : eligibility.reasons),
      ...(problem ? [`signal "${s.id}": ${problem}`] : []),
    ];
    const ecu = ecuIndex.get(s.ecu);
    if (reasons.length > 0 || ecu === undefined) {
      omit(
        `signal ${s.id}`,
        reasons.length > 0 ? reasons : [`signal "${s.id}": ECU "${s.ecu}" is not emitted`],
      );
      continue;
    }
    const d = s.decode;
    signals.push({
      id: s.id,
      ecu,
      request: hexBytes(s.request),
      offset: d.offset,
      bit: d.type === "bits" ? d.bit : 0,
    });
  }

  for (const list of [p.match.vin_wmi, p.match.calid_prefix]) {
    if (list.length > C_LIMITS.maxMatchEntries) {
      throw new ProfileCGenError(`${p.id}: more than ${C_LIMITS.maxMatchEntries} match entries`);
    }
  }
  return { profile: p, ident, ecus, actions, signals, sha256: sha256(JSON.stringify(p)) };
}

function byteArray(name: string, bytes: readonly number[]): string {
  return `static const uint8_t ${name}[] = {${bytes.map(cByte).join(", ")}};`;
}

function stringArray(name: string, items: readonly string[]): string {
  return `static const char *const ${name}[] = {${items.map(cString).join(", ")}};`;
}

function renderProfile(e: EmittedProfile, setLower: string): string[] {
  const p = e.profile;
  const k = `k_${e.ident}`;
  const lines: string[] = [`/* ---- profile ${p.id} ---- */`, ""];

  if (e.ecus.length > 0) {
    lines.push(`static const obda_profile_ecu_t ${k}_ecus[] = {`);
    for (const ecu of e.ecus) {
      const ext = isExtended(ecu.tx);
      lines.push(
        `    {.name = ${cString(ecu.name)}, .tx = ${cHex32(ecu.tx)}, .rx = ${cHex32(ecu.rx)}, .extended = ${ext}, .verified = true},`,
      );
    }
    lines.push("};", "");
  }

  for (const a of e.actions) {
    const an = a.name.toLowerCase();
    a.steps.forEach((s, i) => {
      lines.push(byteArray(`${k}_${an}_${i}_req`, s.request), byteArray(`${k}_${an}_${i}_exp`, s.expect));
    });
    lines.push(`static const obda_profile_step_t ${k}_${an}_steps[] = {`);
    a.steps.forEach((s, i) => {
      const req = `${k}_${an}_${i}_req`;
      const exp = `${k}_${an}_${i}_exp`;
      lines.push(
        `    {.ecu = ${s.ecu}u, .request = ${req}, .request_len = ${s.request.length}u,`,
        `     .expect = ${exp}, .expect_len = ${s.expect.length}u, .delay_ms = ${s.delayMs}u, .verified = true},`,
      );
    });
    lines.push("};", "");
  }

  for (const s of e.signals) lines.push(byteArray(`${k}_sig_${s.id}_req`, s.request));
  if (e.signals.length > 0) {
    lines.push(`static const obda_profile_signal_t ${k}_signals[] = {`);
    for (const s of e.signals) {
      const spec = INTERLOCK_SIGNALS[s.id];
      const decode = spec.decode === "flag" ? "OBDA_SIGNAL_DECODE_FLAG_BIT" : "OBDA_SIGNAL_DECODE_U8_KMH";
      lines.push(
        `    {.kind = ${spec.kind}, .ecu = ${s.ecu}u, .request = ${k}_sig_${s.id}_req, .request_len = ${s.request.length}u,`,
        `     .offset = ${s.offset}u, .bit = ${s.bit}u, .decode = ${decode}, .verified = true},`,
      );
    }
    lines.push("};", "");
  }

  const wmi = p.match.vin_wmi;
  const calid = p.match.calid_prefix;
  if (wmi.length > 0) lines.push(stringArray(`${k}_vin_wmi`, wmi));
  if (calid.length > 0) lines.push(stringArray(`${k}_calid_prefix`, calid));
  if (wmi.length > 0 || calid.length > 0) lines.push("");

  const caps = e.signals
    .map((s) => INTERLOCK_SIGNALS[s.id].cap)
    .filter((c): c is NonNullable<typeof c> => c !== undefined);
  lines.push(`const obda_profile_t ${setLower}_${e.ident} = {`);
  lines.push(`    .id = ${cString(p.id)},`);
  lines.push(e.ecus.length > 0 ? `    .ecus = ${k}_ecus,` : "    .ecus = NULL,");
  lines.push(`    .ecu_count = ${e.ecus.length}u,`);
  lines.push(`    .caps = ${caps.length > 0 ? caps.join(" | ") : "0u"},`);
  if (e.actions.length > 0) {
    lines.push("    .actions =", "        {");
    for (const a of e.actions) {
      const an = a.name.toLowerCase();
      const pre =
        a.preconditions.length > 0 ? a.preconditions.map((c) => PRECOND_MACRO[c]).join(" | ") : "0u";
      const wake = a.wake
        ? `{.method = OBDA_WAKE_CAN_FRAME, .frame = {.id = ${cHex32(a.wake.id)}, .extended = ${a.wake.extended}, .dlc = ${a.wake.data.length}u, .data = {${a.wake.data.map(cByte).join(", ")}}}, .verified = true}`
        : "{.method = OBDA_WAKE_NONE}";
      lines.push(
        `            [OBDA_CMD_${a.name}] =`,
        "                {",
        "                    .defined = true,",
        "                    .verified = true,",
        `                    .preconditions = ${pre},`,
        `                    .wake = ${wake},`,
        `                    .steps = ${k}_${an}_steps,`,
        `                    .step_count = ${a.steps.length}u,`,
        "                },",
      );
    }
    lines.push("        },");
  }
  lines.push("};", "");
  return lines;
}

function renderEntry(e: EmittedProfile, setLower: string): string {
  const k = `k_${e.ident}`;
  const wmi = e.profile.match.vin_wmi.length;
  const calid = e.profile.match.calid_prefix.length;
  return [
    "    {",
    `        .profile = &${setLower}_${e.ident},`,
    `        .content_sha256 = ${cString(e.sha256)},`,
    `        .vin_wmi = ${wmi > 0 ? `${k}_vin_wmi` : "NULL"},`,
    `        .vin_wmi_count = ${wmi}u,`,
    `        .calid_prefix = ${calid > 0 ? `${k}_calid_prefix` : "NULL"},`,
    `        .calid_prefix_count = ${calid}u,`,
    `        .signals = ${e.signals.length > 0 ? `${k}_signals` : "NULL"},`,
    `        .signal_count = ${e.signals.length}u,`,
    "    },",
  ].join("\n");
}

const profileArraySchema = z.array(z.unknown());

/**
 * Validates the profiles (same rules as build:profiles; throws on any issue) and renders the C header and source
 * for one profile set. Throws `ProfileCGenError` when verified data would be refused by the firmware or does not
 * fit the header's limits.
 */
export function generateProfilesC(input: readonly unknown[], options: ProfileCOptions): ProfileCOutput {
  const raw = profileArraySchema.parse(input);
  if (!SET_NAME_RE.test(options.setName)) throw new ProfileCGenError(`invalid set name "${options.setName}"`);
  const issues = validateProfiles(raw);
  if (issues.length > 0) {
    throw new ProfileCGenError(
      `invalid vehicle profiles: ${issues.map((i) => `${i.profile} [${i.rule}] ${i.message}`).join("; ")}`,
    );
  }
  const profiles = raw
    .map((r) => vehicleProfileSchema.parse(r))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const idents = new Set<string>();
  for (const p of profiles) {
    const ident = cIdentifier(p.id);
    if (idents.has(ident)) throw new ProfileCGenError(`two profiles map to the C name ${ident}`);
    idents.add(ident);
  }

  const omitted: OmittedItem[] = [];
  const emitted = profiles.map((p) => emitProfile(p, options.sha256, omitted));
  // Same text as dist/vehicle-profiles.json with an empty version: the first 12 hex digits are the bundle's
  // `content-<hash>` version, so the app and the firmware can tell they carry the same profiles.
  const sourceSha256 = options.sha256(buildProfilesJson(raw, ""));
  const setLower = cIdentifier(options.setName);
  const setUpper = setLower.toUpperCase();
  const banner = [
    "/*",
    " * GENERATED FILE - DO NOT EDIT.",
    " * Generator: packages/vehicle-profiles/src/c-gen.ts (pnpm --filter @obda/vehicle-profiles build:profiles:c)",
    ` * Source: ${commentText(options.sourceLabel)} (${profiles.length} profile${profiles.length === 1 ? "" : "s"})`,
    ` * Source sha256: ${sourceSha256}`,
    " * Only verified data the firmware may act on is emitted (CLAUDE.md rule 7). SECURITY-REVIEW.",
    " */",
  ];

  const header = [
    ...banner,
    "#pragma once",
    "",
    '#include "obda_profile_set.h"',
    "",
    "#ifdef __cplusplus",
    'extern "C" {',
    "#endif",
    "",
    `#define ${setUpper}_COUNT ${profiles.length}u`,
    `#define ${setUpper}_SOURCE_SHA256 ${cString(sourceSha256)}`,
    "",
    `/* ${setUpper}_COUNT entries, then one entry with .profile == NULL. */`,
    `extern const obda_profile_entry_t ${setLower}[${setUpper}_COUNT + 1u];`,
    "",
    ...emitted.map((e) => `extern const obda_profile_t ${setLower}_${e.ident}; /* ${e.profile.id} */`),
    ...(emitted.length > 0 ? [""] : []),
    "#ifdef __cplusplus",
    "}",
    "#endif",
    "",
  ].join("\n");

  const omittedLines =
    omitted.length === 0
      ? []
      : [
          "/*",
          " * Left out (not verified or not readable by the firmware):",
          ...omitted.map((o) => ` *   ${commentText(`${o.profile} ${o.item}: ${o.reasons.join("; ")}`)}`),
          " */",
          "",
        ];

  const source = [
    ...banner,
    `#include "${setLower}.h"`,
    "",
    "#include <stddef.h>",
    "",
    ...omittedLines,
    ...emitted.flatMap((e) => renderProfile(e, setLower)),
    `const obda_profile_entry_t ${setLower}[${setUpper}_COUNT + 1u] = {`,
    ...emitted.map((e) => renderEntry(e, setLower)),
    "    {.profile = NULL},",
    "};",
    "",
  ].join("\n");

  return { header, source, sourceSha256, omitted };
}
