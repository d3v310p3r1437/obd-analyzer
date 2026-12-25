// Sharing a device with family members (docs/specs/access-control.md): the rules behind the share screens,
// kept free of React so they can be tested. The owner confirms an invite with the phone's biometric/PIN
// gate and a server proof for `share:<device>:invite` (the server always asks for one); the invite code is
// shown once and never stored by the app.
// SECURITY-REVIEW: an invite hands someone a key to the car.

import { stepUpSharePurpose } from "@obda/protocol";
import type { AccessApi } from "../api/endpoints";
import { ApiError } from "../api/http";
import type { ActivityActor, ActivityEntry, CreatedInvite, GrantView, ShareRole } from "../api/schemas";
import type { ServerStepUp } from "../remote/server-step-up";
import type { StepUpAuthenticator } from "../remote/step-up";

/** Step-up purpose of an invite (`share:<device>:invite`, @obda/protocol `stepUpSharePurpose`). */
export function sharePurpose(deviceId: string): string {
  return stepUpSharePurpose(deviceId, { kind: "invite" });
}

export type AccessErrorKey =
  | "network"
  | "rate_limited"
  | "too_many_shares"
  | "not_found"
  | "own_device"
  | "already_shared"
  | "engine_sharing_disabled"
  | "duration_too_long"
  | "device_inactive"
  | "location_not_allowed"
  | "already_approved"
  | "step_up"
  | "step_up_cancelled"
  /** This sign-in has no step-up key (signed in before the feature or without a CSPRNG): sign in again. */
  | "sign_in_again"
  | "no_session"
  | "failed";

const SERVER_CODES: Partial<Record<string, AccessErrorKey>> = {
  too_many_shares: "too_many_shares",
  own_device: "own_device",
  already_shared: "already_shared",
  engine_sharing_disabled: "engine_sharing_disabled",
  duration_too_long: "duration_too_long",
  device_inactive: "device_inactive",
  location_not_allowed: "location_not_allowed",
  already_approved: "already_approved",
  step_up_required: "step_up",
  step_up_invalid: "step_up",
  step_up_not_enrolled: "sign_in_again",
};

/** The i18n key part (`access.error.<key>`) for any failure of the share API. */
export function accessErrorOf(err: unknown): AccessErrorKey {
  if (!(err instanceof ApiError)) return "failed";
  const known = err.serverCode === undefined ? undefined : SERVER_CODES[err.serverCode];
  if (known !== undefined) return known;
  switch (err.code) {
    case "network":
    case "timeout":
      return "network";
    case "rate_limited":
      return "rate_limited";
    case "not_found":
      return "not_found";
    case "unauthorized":
    case "no_session":
      return "no_session";
    default:
      return "failed";
  }
}

const TOKEN_RE = /inv_[A-Za-z0-9_-]{43}/;

/**
 * The invite code in whatever the invitee pasted (the bare code, or the whole message the owner sent).
 * Null when there is none, so nothing else from the pasted text is ever sent.
 */
export function parseInviteCode(text: string): string | null {
  const match = TOKEN_RE.exec(text);
  if (match === null) return null;
  const end = match.index + match[0].length;
  // A longer run of code characters is not this code.
  if (/[A-Za-z0-9_-]/.test(text.charAt(end)) || /[A-Za-z0-9_]/.test(text.charAt(match.index - 1)))
    return null;
  return match[0];
}

/** Guest share lengths offered on the screen, in hours (the server allows up to 7 days by default). */
export const GUEST_DURATIONS = [2, 24, 72, 168] as const;

export interface InviteDraft {
  role: ShareRole;
  /** Drivers only; the screen hides the switch for the other roles. */
  engineAllowed: boolean;
  /** May see the car's position; the screen resets it to the role's default when the role changes. */
  locationAllowed: boolean;
  /** Guests only. */
  guestHours: (typeof GUEST_DURATIONS)[number];
  label: string;
}

/** The "may see the position" default of a role (server: drivers yes, viewers and guests no). */
export function defaultLocationAllowed(role: ShareRole): boolean {
  return role === "driver";
}

/** The request body for a draft: engine only for drivers, a length only for guests, no empty label. */
export function inviteBody(d: InviteDraft): {
  role: ShareRole;
  engineAllowed?: boolean;
  durationHours?: number;
  label?: string;
  locationAllowed: boolean;
} {
  const label = d.label.trim().slice(0, 40);
  return {
    role: d.role,
    locationAllowed: d.locationAllowed,
    ...(d.role === "driver" && d.engineAllowed ? { engineAllowed: true } : {}),
    ...(d.role === "guest" ? { durationHours: d.guestHours } : {}),
    ...(label.length > 0 ? { label } : {}),
  };
}

export interface CreateInviteDeps {
  api: Pick<AccessApi, "createInvite">;
  stepUp: StepUpAuthenticator;
  serverStepUp?: ServerStepUp;
}

export type CreateInviteResult = { ok: true; invite: CreatedInvite } | { ok: false; error: AccessErrorKey };

/**
 * Creates an invite after the phone's own gate. A phone without biometrics or a PIN cannot share the car,
 * like it cannot unlock it. The server always needs a proof made with this session's step-up key; a session
 * without one is asked to sign in again (which enrolls a key) instead of sending a request that must fail.
 */
export async function createInvite(
  deps: CreateInviteDeps,
  deviceId: string,
  draft: InviteDraft,
  prompt: { message: string; cancelLabel: string },
): Promise<CreateInviteResult> {
  const gate = await deps.stepUp.authenticate(prompt);
  if (!gate.ok) return { ok: false, error: gate.reason === "cancelled" ? "step_up_cancelled" : "step_up" };
  let stepUpProof: string | undefined;
  if (deps.serverStepUp) {
    const proof = await deps.serverStepUp.proof(sharePurpose(deviceId));
    if (proof.ok) stepUpProof = proof.proof;
    else if (proof.error === "network") return { ok: false, error: "network" };
    else if (proof.error === "rate_limited") return { ok: false, error: "rate_limited" };
    else if (proof.error === "no_session") return { ok: false, error: "no_session" };
    else if (proof.error === "not_enrolled") return { ok: false, error: "sign_in_again" };
    else return { ok: false, error: "step_up" };
  }
  try {
    const invite = await deps.api.createInvite(
      deviceId,
      inviteBody(draft),
      stepUpProof === undefined ? {} : { stepUpProof },
    );
    return { ok: true, invite };
  } catch (err) {
    return { ok: false, error: accessErrorOf(err) };
  }
}

// --- the owner's activity feed (SECURITY-REVIEW area 4) -----------------------------------------------------

/** i18next-style translate function: a key and its values. */
export type Translate = (key: string, values?: Record<string, string | number>) => string;

const ACCESS_EVENTS = new Set([
  "invite_created",
  "invite_cancelled",
  "invite_accepted",
  "grant_revoked",
  "grant_left",
  "grant_expired",
  "grant_ended",
]);
const FLEET_EVENTS = new Set([
  "device_added",
  "device_moved",
  "device_removed",
  "device_ended",
  "engine_changed",
  "service_token_created",
  "service_token_cancelled",
  "service_started",
  "service_ended",
  "service_expired",
]);
const RESULT_STATUSES = new Set(["succeeded", "rejected", "failed", "expired"]);

/** Who did it, in words: "You", the owner's own name for a share, or the fleet member's role and fleet. */
export function activityActor(actor: ActivityActor, t: Translate): string {
  switch (actor.kind) {
    case "you":
      return t("access.activity.actor.you");
    case "share":
      return actor.label ?? t(`access.role.${actor.role}`);
    case "member":
      return t("access.activity.actor.member", {
        name: actor.label ?? t(`orgs.role.${actor.role}`),
        org: actor.orgName,
      });
    case "system":
      return t("access.activity.actor.system");
    case "other":
      return t("access.activity.actor.other");
  }
}

/** What happened, in words: the command and its result, or the share or fleet change. */
export function activityWhat(e: ActivityEntry, t: Translate): string {
  if (e.source === "command") {
    const command = e.command ?? "?";
    if (e.event === "denied") return t("access.activity.denied", { command, reason: e.reason ?? "" });
    if (e.event === "created") return t("access.activity.sent", { command });
    if (e.event === "expired") return t("access.activity.noAnswer", { command });
    const result =
      e.status !== undefined && RESULT_STATUSES.has(e.status)
        ? t(`access.activity.result.${e.status}`)
        : t("access.activity.result.other");
    return e.reason === undefined
      ? t("access.activity.done", { command, result })
      : t("access.activity.doneReason", { command, result, reason: e.reason });
  }
  if (e.source === "access") {
    const role = e.shareRole === undefined ? "" : t(`access.role.${e.shareRole}`);
    return ACCESS_EVENTS.has(e.event)
      ? t(`access.activity.access.${e.event}`, { role })
      : t("access.activity.access.other", { role });
  }
  const org = e.orgName ?? "";
  return FLEET_EVENTS.has(e.event)
    ? t(`access.activity.fleet.${e.event}`, { org })
    : t("access.activity.fleet.other", { org });
}

// --- the owner's approval of who joined, and the position switch (SECURITY-REVIEW area 4) ---------------------

export interface ShareChangeDeps {
  api: Pick<AccessApi, "approveGrant" | "setGrantLocation">;
  stepUp: StepUpAuthenticator;
  serverStepUp?: ServerStepUp;
}

type Prompt = { message: string; cancelLabel: string };
type GateResult = { ok: true; stepUpProof?: string } | { ok: false; error: AccessErrorKey };

/** The phone's own gate, then the server proof for `purpose`. */
async function shareGate(
  deps: Pick<ShareChangeDeps, "stepUp" | "serverStepUp">,
  purpose: string,
  prompt: Prompt,
): Promise<GateResult> {
  const gate = await deps.stepUp.authenticate(prompt);
  if (!gate.ok) return { ok: false, error: gate.reason === "cancelled" ? "step_up_cancelled" : "step_up" };
  if (!deps.serverStepUp) return { ok: true };
  const proof = await deps.serverStepUp.proof(purpose);
  if (proof.ok) return { ok: true, stepUpProof: proof.proof };
  if (proof.error === "network") return { ok: false, error: "network" };
  if (proof.error === "rate_limited") return { ok: false, error: "rate_limited" };
  if (proof.error === "no_session") return { ok: false, error: "no_session" };
  if (proof.error === "not_enrolled") return { ok: false, error: "sign_in_again" };
  return { ok: false, error: "step_up" };
}

export type ShareChangeResult = { ok: true; grant: GrantView } | { ok: false; error: AccessErrorKey };

/**
 * The owner approves the person who accepted an engine-enabled invite, after the phone's gate and a proof for
 * `share:<device>:approve:<grant>`: only then does their share work.
 */
export async function approveShare(
  deps: ShareChangeDeps,
  deviceId: string,
  grantId: string,
  prompt: Prompt,
): Promise<ShareChangeResult> {
  const g = await shareGate(deps, stepUpSharePurpose(deviceId, { kind: "approve", grantId }), prompt);
  if (!g.ok) return g;
  try {
    const grant = await deps.api.approveGrant(
      deviceId,
      grantId,
      g.stepUpProof === undefined ? {} : { stepUpProof: g.stepUpProof },
    );
    return { ok: true, grant };
  } catch (err) {
    return { ok: false, error: accessErrorOf(err) };
  }
}

/**
 * The owner's "may see the position" switch for one share. Turning it on passes the phone's gate and a proof
 * for `share:<device>:locate:<grant>`; turning it off never asks (it only takes something away).
 */
export async function setShareLocation(
  deps: ShareChangeDeps,
  deviceId: string,
  grantId: string,
  allowed: boolean,
  prompt: Prompt,
): Promise<ShareChangeResult> {
  let stepUpProof: string | undefined;
  if (allowed) {
    const g = await shareGate(deps, stepUpSharePurpose(deviceId, { kind: "locate", grantId }), prompt);
    if (!g.ok) return g;
    stepUpProof = g.stepUpProof;
  }
  try {
    const grant = await deps.api.setGrantLocation(
      deviceId,
      grantId,
      allowed,
      stepUpProof === undefined ? {} : { stepUpProof },
    );
    return { ok: true, grant };
  } catch (err) {
    return { ok: false, error: accessErrorOf(err) };
  }
}
