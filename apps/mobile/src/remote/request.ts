// Building the remote command request (COMMAND-API) and mapping its errors (pure).
// SECURITY-REVIEW: `confirm: true` is set only with a fresh, unused step-up proof.

import type { CommandRequestBody } from "../api/endpoints";
import { ApiError } from "../api/http";
import { type CommandCode, needsStepUp } from "./commands";
import { type StepUpProof, commandPurpose, consumeStepUp } from "./step-up";

/** COMMAND-API: 16-64 characters [A-Za-z0-9_-]. */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

export type RandomBytes = (length: number) => Uint8Array;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * The platform's CSPRNG when there is one, else a time-and-Math.random fallback. The key is not a
 * secret: it only has to be unique per tap so a retry of the same tap is not run twice.
 */
export const defaultRandomBytes: RandomBytes = (length) => {
  const out = new Uint8Array(length);
  const c = (globalThis as { crypto?: { getRandomValues?(a: Uint8Array): Uint8Array } }).crypto;
  if (c?.getRandomValues) {
    c.getRandomValues(out);
    return out;
  }
  let seed = Date.now() | 0;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) | 0;
    out[i] = (Math.floor(Math.random() * 256) ^ (seed >>> 16)) & 0xff;
  }
  return out;
};

/** 24 characters of base64url alphabet (144 bits). */
export function newIdempotencyKey(random: RandomBytes = defaultRandomBytes): string {
  const bytes = random(24);
  let key = "";
  for (const b of bytes) key += ALPHABET.charAt(b & 63);
  return key;
}

export interface CommandIntent {
  deviceId: string;
  command: CommandCode;
  /** ENGINE_START: the user confirmed the "not in a closed garage" warning (SECURITY.md §2 proposal 4). */
  garageAck?: boolean;
  /** From `requireStepUp(..., commandPurpose(deviceId, command))`; required for UNLOCK/ENGINE_*. */
  stepUp?: StepUpProof | null;
  idempotencyKey: string;
}

export type BuildError = "step_up_required" | "garage_ack_required" | "invalid_key";

/**
 * The POST body for one tap. Consumes the step-up proof: build once per tap and reuse the body (same
 * idempotency key) for a retry after a network error.
 */
export function buildCommandRequest(
  intent: CommandIntent,
  now: number,
): { ok: true; body: CommandRequestBody } | { ok: false; error: BuildError } {
  if (!IDEMPOTENCY_KEY_RE.test(intent.idempotencyKey)) return { ok: false, error: "invalid_key" };
  if (intent.command === "ENGINE_START" && intent.garageAck !== true) {
    return { ok: false, error: "garage_ack_required" };
  }
  const stepUp = needsStepUp(intent.command);
  if (stepUp && !consumeStepUp(intent.stepUp, commandPurpose(intent.deviceId, intent.command), now)) {
    return { ok: false, error: "step_up_required" };
  }
  const body: CommandRequestBody = { command: intent.command, idempotencyKey: intent.idempotencyKey };
  if (intent.command === "ENGINE_START") body.params = { garage_ack: true };
  if (stepUp) body.confirm = true;
  return { ok: true, body };
}

/** Errors the remote-control screen shows (`remote.error.<code>`). */
export type CommandError =
  | "not_configured"
  | "no_session"
  | "network"
  | "not_found"
  | "device_inactive"
  | "confirm_required"
  | "invalid_command"
  | "unsupported"
  | "rate_limited"
  | "service_unavailable"
  /** STEP_UP_REQUIRED server: this session has no server-checked step-up key; sign in again. */
  | "step_up_server_required"
  /** The server refused the step-up proof (expired or used); confirm again. */
  | "step_up_server_invalid"
  /** A web session asked for UNLOCK / ENGINE_*: only the phone app may send them. */
  | "web_client"
  | "failed";

export function commandErrorOf(err: unknown): { error: CommandError; retryAfterSeconds?: number } {
  if (!(err instanceof ApiError)) return { error: "failed" };
  const sc = err.serverCode;
  switch (err.code) {
    case "not_configured":
    case "no_session":
    case "not_found":
      return { error: err.code };
    case "unauthorized":
      return { error: "no_session" };
    case "network":
    case "timeout":
      return { error: "network" };
    case "rate_limited":
      return err.retryAfterSeconds !== undefined
        ? { error: "rate_limited", retryAfterSeconds: err.retryAfterSeconds }
        : { error: "rate_limited" };
    case "conflict":
      return { error: sc === "device_inactive" ? "device_inactive" : "failed" };
    case "unavailable":
      return { error: "service_unavailable" };
    case "forbidden":
      if (sc === "step_up_required") return { error: "step_up_server_required" };
      if (sc === "step_up_invalid") return { error: "step_up_server_invalid" };
      if (sc === "web_client_not_allowed") return { error: "web_client" };
      return { error: "failed" };
    case "bad_request":
      if (sc === "confirm_required") return { error: "confirm_required" };
      if (sc !== undefined && sc.includes("unsupported")) return { error: "unsupported" };
      return { error: "invalid_command" };
    default:
      return { error: "failed" };
  }
}

/** A failed POST that may be sent again with the same body (same idempotency key). */
export function isRetryable(error: CommandError): boolean {
  return error === "network" || error === "service_unavailable" || error === "rate_limited";
}
