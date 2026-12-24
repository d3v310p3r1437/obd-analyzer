import {
  ACTION_NAMES,
  HEX_RE,
  canIdBits,
  vehicleProfileSchema,
  type Precondition,
  type VehicleProfile,
} from "./schema.js";

export interface ValidationIssue {
  /** Profile id, or "?" when the id itself is missing/invalid. */
  profile: string;
  rule:
    | "schema"
    | "duplicate_id"
    | "duplicate_ecu"
    | "duplicate_signal"
    | "unknown_ecu"
    | "can_id_width"
    | "tx_equals_rx"
    | "signal_not_read"
    | "unknown_action"
    | "missing_precondition"
    | "step_service"
    | "step_request"
    | "missing_expect"
    | "io_control_not_returned"
    | "file_layout";
  message: string;
}

/**
 * Services a `signals[].request` may use: reads only (OBD-II 01/02/06/09, KWP 1A/21, UDS/KWP 22).
 * Anything that changes ECU state belongs in `actions`.
 */
export const READ_SERVICES: readonly number[] = [0x01, 0x02, 0x06, 0x09, 0x1a, 0x21, 0x22];

/** Minimum interlocks per action (docs/SECURITY.md §2); the "if checkable" ones are optional. */
export const REQUIRED_PRECONDITIONS: Readonly<Record<string, readonly Precondition[]>> = {
  LOCK: ["speed_zero"],
  UNLOCK: ["speed_zero", "engine_off_or_ignition_off"],
  MIRROR_FOLD: ["speed_zero"],
  MIRROR_UNFOLD: ["speed_zero"],
  ENGINE_START: ["speed_zero", "doors_closed", "battery_ok", "garage_warning_ack"],
  ENGINE_STOP: ["speed_zero", "remote_started"],
};

/**
 * Services an `actions[].steps[].request` may use, with the minimum request length in bytes (service id
 * included): UDS 0x2F IOControlByIdentifier (SID, DID, control option), UDS 0x31 RoutineControl (SID,
 * sub-function, routine id), KWP 0x30 IOControlByLocalIdentifier (SID, local id, control option), KWP 0x3B
 * WriteDataByLocalIdentifier (SID, local id, data) and 0x10 session change (SID, session type).
 * Anything else (reset 0x11, clear DTC 0x14, security access 0x27, downloads 0x34/0x36, memory writes 0x3D, …)
 * is refused.
 */
export const ACTION_SERVICE_MIN_BYTES: Readonly<Record<number, number>> = {
  0x10: 2,
  0x2f: 4,
  0x30: 3,
  0x31: 4,
  0x3b: 3,
};

/** UDS 0x31 routine ids never allowed in an action: 0xFF00 eraseMemory, 0xFF01 checkProgrammingDependencies. */
export const REPROGRAMMING_ROUTINES: readonly string[] = ["ff00", "ff01"];

export const ACTION_SERVICES: readonly number[] = Object.keys(ACTION_SERVICE_MIN_BYTES).map(Number);

export interface StepRequestProblem {
  rule: "step_service" | "step_request";
  message: string;
}

/** Checks an action step request against `ACTION_SERVICES` and the minimum length for its service. */
export function stepRequestProblem(request: string): StepRequestProblem | undefined {
  if (!HEX_RE.test(request)) return { rule: "step_request", message: "request is not even-length hex" };
  const sid = parseInt(request.slice(0, 2), 16);
  const min = Object.hasOwn(ACTION_SERVICE_MIN_BYTES, sid) ? ACTION_SERVICE_MIN_BYTES[sid] : undefined;
  if (min === undefined) {
    return { rule: "step_service", message: `service ${hex(sid)} is not an allowed action service` };
  }
  const bytes = request.length / 2;
  if (bytes < min) {
    return {
      rule: "step_request",
      message: `service ${hex(sid)} request needs at least ${min} bytes, got ${bytes}`,
    };
  }
  if (sid === 0x31) {
    const rid = request.slice(4, 8).toLowerCase();
    if (REPROGRAMMING_ROUTINES.includes(rid)) {
      return {
        rule: "step_service",
        message: `routine 0x${rid} is a reprogramming routine, not a body action`,
      };
    }
  }
  return undefined;
}

/**
 * A UDS 0x2F IOControlByIdentifier step that takes an output over (control option other than 0x00
 * returnControlToECU) must be followed in the same action by a 0x2F returnControlToECU for the same DID to the
 * same ECU (obda_action_io_control_returned in the firmware). Returns the index of the first step that is
 * never handed back, or undefined.
 */
export function ioControlNotReturned(steps: readonly { ecu: string; request: string }[]): number | undefined {
  const parsed = steps.map((s) => ({ ecu: s.ecu, r: s.request.toLowerCase() }));
  const isIo = (r: string): boolean => HEX_RE.test(r) && r.length >= 8 && r.startsWith("2f");
  const isReturn = (r: string): boolean => isIo(r) && r.slice(6, 8) === "00";
  for (let i = 0; i < parsed.length; i++) {
    const s = parsed[i];
    if (!s || !isIo(s.r) || isReturn(s.r)) continue;
    const did = s.r.slice(2, 6);
    const returned = parsed
      .slice(i + 1)
      .some((t) => t.ecu === s.ecu && isReturn(t.r) && t.r.slice(2, 6) === did);
    if (!returned) return i;
  }
  return undefined;
}

/** Interlocks an action is missing (docs/SECURITY.md §2); empty for names without a minimum. */
export function missingPreconditions(name: string, declared: readonly Precondition[]): Precondition[] {
  const required = Object.hasOwn(REQUIRED_PRECONDITIONS, name) ? REQUIRED_PRECONDITIONS[name] : undefined;
  return (required ?? []).filter((c) => !declared.includes(c));
}

export function isActionName(name: string): boolean {
  return (ACTION_NAMES as readonly string[]).includes(name);
}

function idOf(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) return "?";
  const id: unknown = (raw as { id?: unknown }).id;
  return typeof id === "string" && id !== "" ? id : "?";
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

function hex(n: number): string {
  return `0x${n.toString(16).toUpperCase()}`;
}

function profileIssues(p: VehicleProfile): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const add = (rule: ValidationIssue["rule"], message: string) => out.push({ profile: p.id, rule, message });

  for (const name of duplicates(p.ecus.map((e) => e.name)))
    add("duplicate_ecu", `ECU "${name}" is defined twice`);
  for (const id of duplicates(p.signals.map((s) => s.id)))
    add("duplicate_signal", `signal "${id}" is defined twice`);

  for (const e of p.ecus) {
    if (canIdBits(e.tx) !== canIdBits(e.rx)) {
      add(
        "can_id_width",
        `ECU "${e.name}": tx ${hex(e.tx)} and rx ${hex(e.rx)} must both be 11-bit or 29-bit`,
      );
    }
    if (e.tx === e.rx) add("tx_equals_rx", `ECU "${e.name}": tx and rx are both ${hex(e.tx)}`);
  }

  const ecuNames = new Set(p.ecus.map((e) => e.name));
  for (const s of p.signals) {
    if (!ecuNames.has(s.ecu)) add("unknown_ecu", `signal "${s.id}" uses unknown ECU "${s.ecu}"`);
    const sid = parseInt(s.request.slice(0, 2), 16);
    if (!READ_SERVICES.includes(sid)) {
      add("signal_not_read", `signal "${s.id}": service ${hex(sid)} is not a read service`);
    }
  }

  for (const [name, action] of Object.entries(p.actions)) {
    if (!isActionName(name)) {
      add("unknown_action", `action "${name}" is not a whitelisted command (${ACTION_NAMES.join(", ")})`);
    }
    action.steps.forEach((step, i) => {
      const where = `action "${name}" step ${i}`;
      if (!ecuNames.has(step.ecu)) add("unknown_ecu", `${where} uses unknown ECU "${step.ecu}"`);
      const problem = stepRequestProblem(step.request);
      if (problem) add(problem.rule, `${where}: ${problem.message}`);
      if ((step.verified || action.verified) && !step.expect) {
        add("missing_expect", `${where} is verified but has no expected response (expect)`);
      }
    });
    const held = ioControlNotReturned(action.steps);
    if (held !== undefined) {
      add(
        "io_control_not_returned",
        `action "${name}" step ${held}: 0x2F takes an output over and no later step hands it back (returnControlToECU)`,
      );
    }
    const missing = missingPreconditions(name, action.preconditions);
    if (missing.length > 0) {
      add("missing_precondition", `action "${name}" must declare preconditions: ${missing.join(", ")}`);
    }
  }
  return out;
}

/** Schema + cross-reference rules. Returns an empty list when every profile is valid. */
export function validateProfiles(profiles: readonly unknown[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const raw of profiles) {
    const parsed = vehicleProfileSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push({
        profile: idOf(raw),
        rule: "schema",
        message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      continue;
    }
    const p = parsed.data;
    if (seen.has(p.id)) {
      issues.push({ profile: p.id, rule: "duplicate_id", message: "profile id appears more than once" });
      continue;
    }
    seen.add(p.id);
    issues.push(...profileIssues(p));
  }
  return issues;
}

export interface ProfileFile {
  /** Path relative to the profiles/ directory, with "/" separators, e.g. `toyota/toyota-prius-zvw30.yaml`. */
  path: string;
  data: unknown;
}

/** Directory name for a make: "Toyota" → "toyota", "Land Rover" → "land-rover". */
export function makeDir(make: string): string {
  return make
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** `validateProfiles` plus the file layout rule: `profiles/<make>/<id>.yaml` (one profile per file). */
export function validateProfileFiles(files: readonly ProfileFile[]): ValidationIssue[] {
  const issues = validateProfiles(files.map((f) => f.data));
  for (const f of files) {
    const parsed = vehicleProfileSchema.safeParse(f.data);
    if (!parsed.success) continue;
    const expected = `${makeDir(parsed.data.make)}/${parsed.data.id}`;
    if (f.path !== `${expected}.yaml` && f.path !== `${expected}.yml`) {
      issues.push({
        profile: parsed.data.id,
        rule: "file_layout",
        message: `${f.path}: expected ${expected}.yaml`,
      });
    }
  }
  return issues;
}
