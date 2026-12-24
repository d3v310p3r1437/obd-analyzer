// Server-checked step-up (proposal, docs/specs/device-provisioning.md §9): after the phone's own
// biometric/PIN gate (step-up.ts) the app asks the server for a challenge and signs it with the session's
// step-up key, so the server itself can check that this phone confirmed this one command or SMS key fetch.
// SECURITY-REVIEW: the proof is made only after a successful local gate; it is single-use and ≤ 60 s.

import { signStepUp } from "@obda/protocol";
import type { StepUpApi } from "../api/endpoints";
import { ApiError } from "../api/http";
import type { SessionStepUpKey } from "../auth/step-up-key";

export interface ServerStepUpDeps {
  api: StepUpApi;
  /** The current session's enrolled key (session store), or null. */
  key(): Promise<SessionStepUpKey | null>;
}

export type ServerProofError =
  /** This session has no step-up key on the phone or on the server: sign in again to get one. */
  "not_enrolled" | "network" | "rate_limited" | "no_session" | "failed";

export type ServerProofResult =
  { ok: true; proof: string } | { ok: false; error: ServerProofError; retryAfterSeconds?: number };

export interface ServerStepUp {
  /** A proof for one purpose. Call only after the local biometric/PIN gate succeeded. */
  proof(purpose: string, signal?: AbortSignal): Promise<ServerProofResult>;
}

export function createServerStepUp(deps: ServerStepUpDeps): ServerStepUp {
  return {
    async proof(purpose, signal) {
      let key: SessionStepUpKey | null;
      try {
        key = await deps.key();
      } catch {
        // The phone's biometric prompt guarding the key was cancelled or failed: not a missing key.
        return { ok: false, error: "failed" };
      }
      if (key === null) return { ok: false, error: "not_enrolled" };
      try {
        const c = await deps.api.challenge(purpose, signal ? { signal } : {});
        const sig = signStepUp(
          { challengeId: c.challengeId, nonce: c.nonce, sessionId: key.sessionId, purpose },
          key.secretKey,
        );
        return { ok: true, proof: `${c.challengeId}.${sig}` };
      } catch (err) {
        return { ok: false, ...proofErrorOf(err) };
      }
    },
  };
}

function proofErrorOf(err: unknown): { error: ServerProofError; retryAfterSeconds?: number } {
  if (!(err instanceof ApiError)) return { error: "failed" };
  switch (err.code) {
    case "conflict":
      return { error: err.serverCode === "step_up_not_enrolled" ? "not_enrolled" : "failed" };
    case "network":
    case "timeout":
      return { error: "network" };
    case "rate_limited":
      return err.retryAfterSeconds !== undefined
        ? { error: "rate_limited", retryAfterSeconds: err.retryAfterSeconds }
        : { error: "rate_limited" };
    case "unauthorized":
    case "no_session":
      return { error: "no_session" };
    default:
      return { error: "failed" };
  }
}
