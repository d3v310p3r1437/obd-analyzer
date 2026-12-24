// Remote command catalogue and the rules for which buttons the remote-control screen shows (pure).
// The device decides for real (firmware interlocks, SECURITY.md §2); these rules only keep the app from
// offering what cannot work and from sending a high-risk command without a step-up on the phone.

import { COMMAND_CODES, type CommandCode } from "@obda/protocol";

export type { CommandCode };

export type CommandRisk = "low" | "medium" | "high";

export interface CommandInfo {
  code: CommandCode;
  risk: CommandRisk;
  /** Biometric/PIN on the phone first; the request then carries `confirm: true` (COMMAND-API). */
  stepUp: boolean;
  /** Ask "are you sure" in a dialog before anything happens. */
  confirmDialog: boolean;
  /** Acts on the car (body or engine), so a moving car makes it pointless (the device refuses). */
  actuates: boolean;
  /** Needs a remote-start module in the car (P4-04). */
  remoteStart: boolean;
}

/** UI order; mirrors docs/specs/command-protocol.md §1. */
export const COMMAND_INFO: readonly CommandInfo[] = [
  { code: "STATUS", risk: "low", stepUp: false, confirmDialog: false, actuates: false, remoteStart: false },
  { code: "LOCATE", risk: "low", stepUp: false, confirmDialog: false, actuates: false, remoteStart: false },
  { code: "LOCK", risk: "medium", stepUp: false, confirmDialog: false, actuates: true, remoteStart: false },
  { code: "UNLOCK", risk: "high", stepUp: true, confirmDialog: true, actuates: true, remoteStart: false },
  {
    code: "MIRROR_FOLD",
    risk: "low",
    stepUp: false,
    confirmDialog: false,
    actuates: true,
    remoteStart: false,
  },
  {
    code: "MIRROR_UNFOLD",
    risk: "low",
    stepUp: false,
    confirmDialog: false,
    actuates: true,
    remoteStart: false,
  },
  {
    code: "ENGINE_START",
    risk: "high",
    stepUp: true,
    confirmDialog: true,
    actuates: true,
    remoteStart: true,
  },
  {
    code: "ENGINE_STOP",
    risk: "medium",
    stepUp: true,
    confirmDialog: true,
    actuates: true,
    remoteStart: true,
  },
];

export function commandInfo(code: CommandCode): CommandInfo {
  return COMMAND_INFO.find((c) => c.code === code) as CommandInfo;
}

export function isCommandCode(value: string): value is CommandCode {
  return (COMMAND_CODES as readonly string[]).includes(value);
}

/** Commands that need a biometric/PIN step-up before the request (and before any SMS is built). */
export function needsStepUp(code: CommandCode): boolean {
  return commandInfo(code).stepUp;
}

/** SECURITY.md §2: remote start runs at most 15 minutes; ENGINE_STOP only makes sense inside that window. */
export const REMOTE_START_WINDOW_MS = 15 * 60_000;
/** Telemetry older than this is not used for the "car is moving" warning. */
export const MOTION_FRESH_MS = 2 * 60_000;

/** Phone-side step-up state (see step-up.ts). */
export type StepUpAvailability = "ready" | "not_enrolled" | "unavailable" | "checking";

/** What the app has learned about this device's remote-start module. */
export type RemoteStartKnowledge = "unknown" | "absent";

export interface AvailabilityInput {
  /** Device status from the server (`active` | `suspended` | `retired` | newer codes). */
  deviceStatus: string;
  locationConsent: boolean;
  /** A command of this screen is being sent or tracked. */
  busy: boolean;
  stepUp: StepUpAvailability;
  remoteStart: RemoteStartKnowledge;
  /** Commands the device or server rejected as unsupported (no verified profile action, not whitelisted). */
  unsupported: ReadonlySet<CommandCode>;
  /** When a remote ENGINE_START last succeeded (or was accepted) on this device, as far as the app knows. */
  lastRemoteStartAt: number | null;
  telemetry: { at: number; speedKmh: number | null; motion: boolean | null } | null;
  now: number;
  /**
   * A car shared with this user (docs/specs/access-control.md): only the commands the share's role allows
   * are shown. Absent for the owner. The server and the device check the role again.
   */
  allowed?: ReadonlySet<CommandCode>;
  /**
   * The web/PWA build: UNLOCK, ENGINE_START and ENGINE_STOP are shown disabled (`web_client`). The server
   * refuses them to a web session until it can check the browser's WebAuthn assertion itself.
   */
  webClient?: boolean;
}

/** i18n key suffixes under `remote.disabled.*`. */
export type DisabledReason =
  | "device_inactive"
  | "busy"
  | "unsupported"
  | "no_remote_start_module"
  | "step_up_not_enrolled"
  | "step_up_unavailable"
  | "step_up_checking"
  | "web_client";

/** i18n key suffixes under `remote.warning.*`. */
export type CommandWarning = "garage" | "unlock" | "moving" | "no_location_consent" | "stop_only_remote";

export interface CommandAvailability {
  code: CommandCode;
  visible: boolean;
  enabled: boolean;
  disabledReason: DisabledReason | null;
  warnings: CommandWarning[];
  stepUp: boolean;
  confirmDialog: boolean;
}

function movingHint(input: AvailabilityInput): boolean {
  const tel = input.telemetry;
  if (!tel || input.now - tel.at > MOTION_FRESH_MS || tel.at > input.now + 60_000) return false;
  return (tel.speedKmh !== null && tel.speedKmh > 0) || tel.motion === true;
}

function recentRemoteStart(input: AvailabilityInput): boolean {
  const at = input.lastRemoteStartAt;
  return at !== null && at <= input.now + 60_000 && input.now - at <= REMOTE_START_WINDOW_MS;
}

/** Visibility, enablement and warnings of every whitelist command, in UI order. */
export function commandAvailability(input: AvailabilityInput): CommandAvailability[] {
  const moving = movingHint(input);
  return COMMAND_INFO.map((info) => {
    const warnings: CommandWarning[] = [];
    if (info.code === "ENGINE_START") warnings.push("garage");
    if (info.code === "UNLOCK") warnings.push("unlock");
    if (info.code === "ENGINE_STOP") warnings.push("stop_only_remote");
    if (info.code === "LOCATE" && !input.locationConsent) warnings.push("no_location_consent");
    if (info.actuates && moving) warnings.push("moving");

    // ENGINE_STOP is only relevant right after a remote start of this device (the device refuses any
    // other stop: NOT_REMOTE_STARTED); with no module there is nothing to stop.
    let visible = input.allowed === undefined || input.allowed.has(info.code);
    if (info.code === "ENGINE_STOP") {
      visible = visible && input.remoteStart !== "absent" && recentRemoteStart(input);
    }

    let disabledReason: DisabledReason | null = null;
    if (info.stepUp && input.webClient === true) disabledReason = "web_client";
    else if (input.deviceStatus !== "active") disabledReason = "device_inactive";
    else if (info.remoteStart && input.remoteStart === "absent") disabledReason = "no_remote_start_module";
    else if (input.unsupported.has(info.code)) disabledReason = "unsupported";
    else if (info.stepUp && input.stepUp === "not_enrolled") disabledReason = "step_up_not_enrolled";
    else if (info.stepUp && input.stepUp === "unavailable") disabledReason = "step_up_unavailable";
    else if (info.stepUp && input.stepUp === "checking") disabledReason = "step_up_checking";
    else if (input.busy) disabledReason = "busy";

    return {
      code: info.code,
      visible,
      enabled: visible && disabledReason === null,
      disabledReason,
      warnings,
      stepUp: info.stepUp,
      confirmDialog: info.confirmDialog,
    };
  });
}

/** Reasons (device or server) that mean "this car/device cannot do this command at all". */
const UNSUPPORTED_REASONS = new Set(["UNSUPPORTED_PROFILE", "NOT_WHITELISTED", "UNSUPPORTED"]);

/**
 * What a final command teaches the app about the device: a remote-start module is missing, or the
 * command has no verified profile action. Everything else (interlocks, cooldowns) is temporary.
 */
export function learnFromOutcome(
  command: CommandCode,
  status: string,
  reason: string | null,
): { remoteStartAbsent: boolean; unsupported: boolean } {
  if (status !== "rejected" && status !== "failed") return { remoteStartAbsent: false, unsupported: false };
  const code = normalizeReasonCode(reason);
  const info = commandInfo(command);
  if (code === "NO_REMOTE_START_MODULE" && info.remoteStart)
    return { remoteStartAbsent: true, unsupported: false };
  return { remoteStartAbsent: false, unsupported: code !== null && UNSUPPORTED_REASONS.has(code) };
}

/** Upper-case reason code with a safe charset, or null (unknown codes are shown with a generic text). */
export function normalizeReasonCode(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined) return null;
  const code = reason.trim().toUpperCase();
  return /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}
