// Human-readable texts for command statuses and deny/reject reasons (pure: returns i18n keys).
// Reason names follow the firmware (firmware/components/cmd/include/obda_interlock.h obda_il_reason_name,
// obda_mqtt_cmd.h, obda_sms.h) and the SMS reply statuses of docs/specs/command-protocol.md §3.

import { normalizeReasonCode } from "./commands";

export const COMMAND_STATUSES = [
  "queued",
  "sent",
  "acked",
  "succeeded",
  "rejected",
  "failed",
  "expired",
] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

export const FINAL_STATUSES: ReadonlySet<string> = new Set(["succeeded", "rejected", "failed", "expired"]);

export function isFinalStatus(status: string): boolean {
  return FINAL_STATUSES.has(status);
}

/** `remote.status.<status>`; statuses a newer server adds read as "in progress". */
export function statusKey(status: string): string {
  return (COMMAND_STATUSES as readonly string[]).includes(status)
    ? `remote.status.${status}`
    : "remote.status.unknown";
}

export type StatusTone = "pending" | "success" | "failure";

export function statusTone(status: string): StatusTone {
  if (status === "succeeded") return "success";
  if (isFinalStatus(status)) return "failure";
  return "pending";
}

/**
 * Every reason code with its own text (`remote.reason.<CODE>`). Interlock reasons of the firmware, the
 * device's verification rejects (MQTT/SMS) and the SMS reply statuses.
 */
export const KNOWN_REASONS = [
  // obda_interlock.h (obda_il_reason_name)
  "INVALID_ARG",
  "NOT_WHITELISTED",
  "UNSUPPORTED_PROFILE",
  "NO_REMOTE_START_MODULE",
  "POWER_CUTOFF",
  "SPEED_UNKNOWN",
  "SPEED_NOT_ZERO",
  "ENGINE_STATE_UNKNOWN",
  "ENGINE_RUNNING",
  "ENGINE_OFF_TOO_RECENT",
  "GEAR_UNKNOWN",
  "GEAR_NOT_PARK",
  "DOORS_UNKNOWN",
  "DOORS_OPEN",
  "HOOD_UNKNOWN",
  "HOOD_OPEN",
  "BATTERY_UNKNOWN",
  "BATTERY_LOW",
  "GARAGE_ACK_MISSING",
  "NOT_REMOTE_STARTED",
  "COOLDOWN",
  "START_STREAK_COOLDOWN",
  "START_HISTORY_UNKNOWN",
  "SCHEDULED_DAILY_LIMIT",
  "PROFILE_INVALID",
  "STEP_UNVERIFIED",
  "STEP_SERVICE",
  "WAKE_REQUIRED",
  "WAKE_UNVERIFIED",
  "TRANSMISSION_UNKNOWN",
  "MANUAL_UNSUPPORTED",
  "HANDBRAKE_UNKNOWN",
  "HANDBRAKE_OFF",
  "MT_NOT_RESERVED",
  "ENGINE_NOT_RUNNING",
  "STANDSTILL_UNPROVABLE",
  "BRAKE_UNKNOWN",
  "BRAKE_PRESSED",
  "RELAY_HW_LIMIT_MISSING",
  // SECURITY.md §2 generic name for an unreadable condition
  "PRECONDITION_UNKNOWN",
  // obda_mqtt_cmd.h / obda_sms.h verification results
  "FORMAT",
  "BAD_SIGNATURE",
  "SCHEMA",
  "WRONG_DEVICE",
  "REPLAY",
  "EXPIRED",
  "UNKNOWN_KID",
  "REVOKED",
  "BAD_MAC",
  "INTERNAL",
  // obda_cmd_pipeline.h: UNLOCK / ENGINE_START without a trusted device clock (command-protocol.md §10.5)
  "CLOCK_UNTRUSTED",
  // SMS reply statuses (command-protocol.md §3)
  "DENIED",
  "PRECOND",
  "UNSUPPORTED",
  "BUSY",
  "ERROR",
] as const;

/** `remote.reason.<CODE>` for a known code, else the generic `remote.reason.generic`. */
export function reasonKey(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined || reason.trim() === "") return null;
  const code = normalizeReasonCode(reason);
  if (code !== null && (KNOWN_REASONS as readonly string[]).includes(code)) return `remote.reason.${code}`;
  return "remote.reason.generic";
}
