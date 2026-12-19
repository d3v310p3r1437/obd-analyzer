// Follows one remote command until a final status by polling GET /v1/devices/:id/commands/:commandId.
// Pure apart from the injected clock, sleep and API call, so the state machine is tested with fake time.
// The app never sends a command again on its own: after a timeout the user is told the outcome is
// unknown and can refresh.

import type { CommandView } from "../api/schemas";
import { type CommandError, commandErrorOf } from "./request";
import { isFinalStatus } from "./status";

export interface TrackerDeps {
  getCommand(commandId: string, signal: AbortSignal): Promise<CommandView>;
  now(): number;
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface TrackOptions {
  /** Longest time the screen keeps polling one command. */
  maxWaitMs?: number;
  /** How long after `expiresAt` the server may still report a final status. */
  expiryGraceMs?: number;
  /** Polling gives up ("lost") after this many failed polls in a row. */
  maxConsecutiveErrors?: number;
}

export const DEFAULT_MAX_WAIT_MS = 120_000;
export const DEFAULT_EXPIRY_GRACE_MS = 30_000;
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;

export type TrackEnd =
  | { kind: "final"; view: CommandView }
  /** No final status in time: the command may still run or have run. */
  | { kind: "timed_out"; view: CommandView }
  /** Polling failed again and again (network): the outcome is unknown. */
  | { kind: "lost"; view: CommandView; error: CommandError }
  /** The server refused the poll for good (signed out, command or device gone). */
  | { kind: "error"; view: CommandView; error: CommandError }
  | { kind: "cancelled"; view: CommandView };

/** 1 s for the first 5 polls, then 2 s up to the 15th, then 5 s. */
export function pollDelayMs(attempt: number): number {
  if (attempt < 5) return 1_000;
  if (attempt < 15) return 2_000;
  return 5_000;
}

/** Back-off after failed polls: 2, 4, 8, ... seconds, at most 15 s. */
export function errorDelayMs(consecutiveErrors: number): number {
  return Math.min(15_000, 1_000 * 2 ** Math.max(1, consecutiveErrors));
}

/** When polling stops: `maxWaitMs` after the start or `expiryGraceMs` after the command expires. */
export function pollDeadline(view: CommandView, startedAt: number, opts: TrackOptions = {}): number {
  const maxWait = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const grace = opts.expiryGraceMs ?? DEFAULT_EXPIRY_GRACE_MS;
  return Math.min(startedAt + maxWait, Math.max(view.expiresAt + grace, startedAt + 10_000));
}

/**
 * Polls until a final status, the deadline, repeated errors or `signal`. `onUpdate` gets every view
 * whose status, reason or result changed (the initial one is not repeated).
 */
export async function trackCommand(
  deps: TrackerDeps,
  initial: CommandView,
  onUpdate: (view: CommandView) => void,
  signal: AbortSignal,
  opts: TrackOptions = {},
): Promise<TrackEnd> {
  const maxErrors = opts.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
  const startedAt = deps.now();
  const deadline = pollDeadline(initial, startedAt, opts);
  let view = initial;
  let attempt = 0;
  let errors = 0;
  let lastError: CommandError = "network";

  while (!isFinalStatus(view.status)) {
    if (signal.aborted) return { kind: "cancelled", view };
    const wait = errors > 0 ? errorDelayMs(errors) : pollDelayMs(attempt);
    if (deps.now() + wait > deadline) {
      return errors > 0 ? { kind: "lost", view, error: lastError } : { kind: "timed_out", view };
    }
    await deps.sleep(wait, signal);
    if (signal.aborted) return { kind: "cancelled", view };
    attempt += 1;
    try {
      const next = await deps.getCommand(view.commandId, signal);
      errors = 0;
      if (next.commandId !== view.commandId) continue;
      if (next.status !== view.status || next.reason !== view.reason || next.updatedAt !== view.updatedAt) {
        view = next;
        onUpdate(view);
      }
    } catch (err) {
      if (signal.aborted) return { kind: "cancelled", view };
      const { error } = commandErrorOf(err);
      if (error === "no_session" || error === "not_found" || error === "not_configured") {
        return { kind: "error", view, error };
      }
      lastError = error;
      errors += 1;
      if (errors >= maxErrors) return { kind: "lost", view, error };
    }
  }
  return { kind: "final", view };
}
