// Trust gate (CLAUDE.md rule 7): data with `verified: false` may be used for reads only.
// Writes (body actions, any request that changes ECU state) need every involved node verified:
// the action, each step, each step's ECU addressing and the wake frame.

import type { Action, VehicleProfile } from "./schema.js";

export type TrustLevel = "verified" | "experimental";

/** UI label source: `experimental` data is shown as "туршилтын". */
export function trustLevel(node: { verified: boolean }): TrustLevel {
  return node.verified ? "verified" : "experimental";
}

export type ProfileRef = { signal: string } | { action: string };

export type WriteEligibility = { ok: true } | { ok: false; reasons: string[] };

type TrustView = Pick<VehicleProfile, "ecus" | "signals" | "actions">;

function ecuReasons(profile: TrustView, name: string, where: string): string[] {
  const ecu = profile.ecus.find((e) => e.name === name);
  if (!ecu) return [`${where}: unknown ECU "${name}"`];
  return ecu.verified ? [] : [`${where}: ECU "${name}" is not verified`];
}

function getAction(profile: TrustView, name: string): Action | undefined {
  return Object.hasOwn(profile.actions, name) ? profile.actions[name] : undefined;
}

function result(reasons: string[]): WriteEligibility {
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Whether a signal's request/addressing may be used in a write path (e.g. as a write target). */
export function signalWriteEligibility(profile: TrustView, signalId: string): WriteEligibility {
  const signal = profile.signals.find((s) => s.id === signalId);
  if (!signal) return { ok: false, reasons: [`unknown signal "${signalId}"`] };
  const reasons: string[] = [];
  if (!signal.verified) reasons.push(`signal "${signalId}" is not verified`);
  reasons.push(...ecuReasons(profile, signal.ecu, `signal "${signalId}"`));
  return result(reasons);
}

/** Whether an action may run (and go into the firmware whitelist). */
export function actionWriteEligibility(profile: TrustView, actionName: string): WriteEligibility {
  const action = getAction(profile, actionName);
  if (!action) return { ok: false, reasons: [`unknown action "${actionName}"`] };
  const reasons: string[] = [];
  if (!action.verified) reasons.push(`action "${actionName}" is not verified`);
  if (action.steps.length === 0) reasons.push(`action "${actionName}" has no steps`);
  action.steps.forEach((step, i) => {
    const where = `action "${actionName}" step ${i}`;
    if (!step.verified) reasons.push(`${where} is not verified`);
    reasons.push(...ecuReasons(profile, step.ecu, where));
  });
  if (action.wake.method !== "none" && !action.wake.verified) {
    reasons.push(`action "${actionName}" wake frame is not verified`);
  }
  return result(reasons);
}

export function writeEligibility(profile: TrustView, ref: ProfileRef): WriteEligibility {
  return "signal" in ref
    ? signalWriteEligibility(profile, ref.signal)
    : actionWriteEligibility(profile, ref.action);
}

export function canUseForWrite(profile: TrustView, ref: ProfileRef): boolean {
  return writeEligibility(profile, ref).ok;
}

export class UnverifiedWriteError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`write not allowed with unverified profile data: ${reasons.join("; ")}`);
    this.name = "UnverifiedWriteError";
  }
}

/** Throws `UnverifiedWriteError` unless the signal/action is fully verified. */
export function assertWriteEligible(profile: TrustView, ref: ProfileRef): void {
  const r = writeEligibility(profile, ref);
  if (!r.ok) throw new UnverifiedWriteError(r.reasons);
}

/** Action names that may go into the firmware whitelist (fully verified), sorted. */
export function whitelistActions(profile: TrustView): string[] {
  return Object.keys(profile.actions)
    .filter((name) => actionWriteEligibility(profile, name).ok)
    .sort();
}
