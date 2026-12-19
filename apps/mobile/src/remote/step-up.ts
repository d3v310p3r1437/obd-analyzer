// Step-up confirmation on the phone (biometric or the phone's own PIN/passcode) before high-risk remote
// commands and before any command SMS is built (SECURITY.md §3). The platform part sits behind
// `StepUpAuthenticator` (expo-local-authentication in step-up-expo.ts); this module holds the rules.
// SECURITY-REVIEW: this gate decides when the app may set `confirm: true` and sign an SMS.

import type { StepUpAvailability } from "./commands";

export type StepUpFailure =
  /** The phone has neither biometrics nor a PIN/passcode set: high-risk commands are refused. */
  | "not_enrolled"
  /** The platform API failed or is missing (e.g. Expo Go without the native module). */
  | "unavailable"
  | "cancelled"
  | "failed"
  /** Too many failed attempts; the phone locked biometrics for now. */
  | "lockout";

export type StepUpOutcome = { ok: true } | { ok: false; reason: StepUpFailure };

export interface StepUpAuthenticator {
  /** Whether a biometric or a device PIN/passcode is enrolled. Never throws. */
  availability(): Promise<Exclude<StepUpAvailability, "checking">>;
  /** Shows the system prompt. Never throws. */
  authenticate(prompt: { message: string; cancelLabel: string }): Promise<StepUpOutcome>;
}

/** How long one successful step-up may be used to send its request or build its SMS. */
export const STEP_UP_MAX_AGE_MS = 60_000;

/**
 * Proof that a step-up succeeded at `at` for one purpose. Only `requireStepUp` creates proofs (they are
 * tracked in a module-private WeakSet), so a request builder can check that a confirmation really came
 * from the gate and is fresh. One proof serves one request or one SMS.
 */
export interface StepUpProof {
  readonly at: number;
  readonly purpose: string;
}

const issued = new WeakSet<StepUpProof>();
const spent = new WeakSet<StepUpProof>();

export type StepUpGateResult = { ok: true; proof: StepUpProof } | { ok: false; reason: StepUpFailure };

/**
 * Asks the phone for a biometric/PIN confirmation. Refuses at once when nothing is enrolled: the
 * command must not go out without it (no silent downgrade to "no confirmation").
 */
export async function requireStepUp(
  auth: StepUpAuthenticator,
  purpose: string,
  prompt: { message: string; cancelLabel: string },
  now: () => number = Date.now,
): Promise<StepUpGateResult> {
  const availability = await auth.availability().catch(() => "unavailable" as const);
  if (availability !== "ready") return { ok: false, reason: availability };
  const outcome = await auth
    .authenticate(prompt)
    .catch((): StepUpOutcome => ({ ok: false, reason: "unavailable" }));
  if (!outcome.ok) return outcome;
  const proof: StepUpProof = Object.freeze({ at: now(), purpose });
  issued.add(proof);
  return { ok: true, proof };
}

/**
 * Uses a proof once for `purpose`. False when it did not come from `requireStepUp`, was made for
 * another purpose, is older than STEP_UP_MAX_AGE_MS (or from the future) or was already used.
 */
export function consumeStepUp(proof: StepUpProof | null | undefined, purpose: string, now: number): boolean {
  if (!proof || !issued.has(proof) || spent.has(proof)) return false;
  if (proof.purpose !== purpose) return false;
  if (now < proof.at - 5_000 || now - proof.at > STEP_UP_MAX_AGE_MS) return false;
  spent.add(proof);
  return true;
}

/** Step-up purposes: one per remote command request, one per SMS. */
export function commandPurpose(deviceId: string, command: string): string {
  return `cmd:${deviceId}:${command}`;
}

export function smsPurpose(deviceId: string, command: string): string {
  return `sms:${deviceId}:${command}`;
}

/** Maps expo-local-authentication's error codes; anything unknown counts as a failed attempt. */
export function stepUpFailureOf(error: string): StepUpFailure {
  switch (error) {
    case "user_cancel":
    case "system_cancel":
    case "app_cancel":
    case "user_fallback":
      return "cancelled";
    case "not_enrolled":
    case "passcode_not_set":
      return "not_enrolled";
    case "lockout":
      return "lockout";
    case "not_available":
      return "unavailable";
    default:
      return "failed";
  }
}
