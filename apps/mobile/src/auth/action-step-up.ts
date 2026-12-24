// Step-up for account actions that are not remote commands: unbinding a device now, and later deleting the
// account, exporting its data or signing out everywhere. The server always asks for a proof made for exactly
// that action (`device:unbind:<id>`, `account:delete|export|logout_all`, @obda/protocol), so a stolen session
// alone cannot take the data or a car away. First the phone's own biometric/PIN gate (WebAuthn in the web
// build), then the server-checked proof signed with the session's step-up key.
// SECURITY-REVIEW.

import type { ServerStepUp } from "../remote/server-step-up";
import type { StepUpAuthenticator } from "../remote/step-up";

export type ActionStepUpError =
  /** The phone has no biometric/PIN, or the check failed or is locked. */
  | "step_up"
  | "step_up_cancelled"
  /** This sign-in has no step-up key (older sign-in): sign out and in again. */
  | "sign_in_again"
  | "network"
  | "rate_limited"
  | "no_session";

export type ActionStepUpResult = { ok: true; proof: string } | { ok: false; error: ActionStepUpError };

export interface ActionStepUpDeps {
  stepUp: StepUpAuthenticator;
  serverStepUp: ServerStepUp;
}

/** The proof for one action; nothing is sent to the server before the phone's gate passed. */
export async function actionStepUp(
  deps: ActionStepUpDeps,
  purpose: string,
  prompt: { message: string; cancelLabel: string },
): Promise<ActionStepUpResult> {
  const local = await deps.stepUp
    .authenticate(prompt)
    .catch(() => ({ ok: false as const, reason: "failed" }));
  if (!local.ok) return { ok: false, error: local.reason === "cancelled" ? "step_up_cancelled" : "step_up" };
  const proof = await deps.serverStepUp.proof(purpose);
  if (proof.ok) return { ok: true, proof: proof.proof };
  switch (proof.error) {
    case "not_enrolled":
      return { ok: false, error: "sign_in_again" };
    case "network":
    case "rate_limited":
    case "no_session":
      return { ok: false, error: proof.error };
    default:
      return { ok: false, error: "step_up" };
  }
}
