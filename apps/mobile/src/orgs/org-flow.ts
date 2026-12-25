// Fleets and workshops (docs/specs/access-control.md §6): the rules behind the organization screens, kept
// free of React so they can be tested. Inviting staff, putting a car in a fleet and giving a workshop a code
// first pass the phone's biometric/PIN gate and a server proof made for exactly that action
// (`org:<org>:invite`, `share:<device>:org:<org>`, `share:<device>:workshop`, `share:<device>:engine:<member>`).
// Codes are shown once and never stored by the app.
// SECURITY-REVIEW: an invite or a car added to a fleet hands people keys to cars.

import { stepUpOrgInvitePurpose, stepUpOrgTransferPurpose, stepUpSharePurpose } from "@obda/protocol";
import type { OrgsApi } from "../api/endpoints";
import { ApiError } from "../api/http";
import type {
  CreatedOrgInvite,
  CreatedServiceToken,
  OrgDetail,
  OrgDevice,
  OrgKind,
  OrgRole,
} from "../api/schemas";
import type { ServerStepUp } from "../remote/server-step-up";
import type { StepUpAuthenticator } from "../remote/step-up";

export type OrgErrorKey =
  | "network"
  | "rate_limited"
  | "not_found"
  | "forbidden"
  | "already_member"
  | "already_in_fleet"
  | "already_in_service"
  | "too_many"
  | "last_owner"
  | "device_inactive"
  | "duration_too_long"
  | "not_a_fleet"
  | "not_a_workshop"
  | "not_an_admin"
  | "invalid_code"
  | "step_up"
  | "step_up_cancelled"
  | "sign_in_again"
  | "no_session"
  | "failed";

const SERVER_CODES: Partial<Record<string, OrgErrorKey>> = {
  role_not_allowed: "forbidden",
  already_member: "already_member",
  already_in_fleet: "already_in_fleet",
  already_in_service: "already_in_service",
  too_many_orgs: "too_many",
  too_many_members: "too_many",
  too_many_groups: "too_many",
  too_many_devices: "too_many",
  too_many_service_links: "too_many",
  last_owner: "last_owner",
  device_inactive: "device_inactive",
  duration_too_long: "duration_too_long",
  not_a_fleet: "not_a_fleet",
  not_a_workshop: "not_a_workshop",
  not_an_admin: "not_an_admin",
  step_up_required: "step_up",
  step_up_invalid: "step_up",
  step_up_not_enrolled: "sign_in_again",
};

/** The i18n key part (`orgs.error.<key>`) for any failure of the organization API. */
export function orgErrorOf(err: unknown): OrgErrorKey {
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

/**
 * The code of the given kind (`org` member invite, `svc` workshop code) in whatever was pasted: the bare code
 * or a whole message. Null when there is none, so nothing else from the pasted text is ever sent.
 */
export function parseCode(kind: "org" | "svc", text: string): string | null {
  const re = new RegExp(`${kind}_[A-Za-z0-9_-]{43}`);
  const match = re.exec(text);
  if (match === null) return null;
  const end = match.index + match[0].length;
  if (/[A-Za-z0-9_-]/.test(text.charAt(end)) || /[A-Za-z0-9_]/.test(text.charAt(match.index - 1)))
    return null;
  return match[0];
}

/** Roles each kind of organization uses (server: ORG_KIND_ROLES). */
const KIND_ROLES: Record<OrgKind, readonly OrgRole[]> = {
  fleet: ["owner", "admin", "fleet_manager", "supervisor", "mechanic", "driver", "viewer"],
  workshop: ["owner", "admin", "mechanic"],
};

/** Who may hand out which role (server: ORG_ASSIGNABLE). Nobody gives more than they hold. */
const ASSIGNABLE: Record<OrgRole, readonly OrgRole[]> = {
  owner: ["admin", "fleet_manager", "supervisor", "mechanic", "driver", "viewer"],
  admin: ["fleet_manager", "supervisor", "mechanic", "driver", "viewer"],
  fleet_manager: ["driver", "viewer"],
  supervisor: [],
  mechanic: [],
  driver: [],
  viewer: [],
};

/** The roles the caller may invite in this kind of organization, in the order the screen shows them. */
export function invitableRoles(kind: OrgKind, myRole: OrgRole): OrgRole[] {
  return ASSIGNABLE[myRole].filter((r) => KIND_ROLES[kind].includes(r));
}

/** Owners and admins manage the organization: groups, cars, every member. */
export function managesOrg(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** Roles that can be given remote engine start on a car (server: the matrix's `remote.engine`). */
export const ENGINE_ROLES: readonly OrgRole[] = ["fleet_manager", "driver"];

/**
 * Members the car's owner can give engine start on one fleet car: fleet managers and drivers whose groups
 * hold the car (only they have a key on it), minus the owner themselves.
 */
export function engineCandidates<
  T extends { memberId: string; role: OrgRole; groupIds: string[]; you: boolean },
>(members: readonly T[], carGroupId: string | null): T[] {
  if (carGroupId === null) return [];
  return members.filter((m) => !m.you && ENGINE_ROLES.includes(m.role) && m.groupIds.includes(carGroupId));
}

/**
 * The change to send for a member being edited: only what differs, so a role or group list edited by someone
 * else meanwhile is not overwritten; null when nothing changed.
 */
export function memberChange(
  current: { role: OrgRole; groupIds: readonly string[] },
  edited: { role: OrgRole; groupIds: readonly string[] },
): { role?: OrgRole; groupIds?: string[] } | null {
  const groups = [...new Set(edited.groupIds)];
  const sameGroups =
    groups.length === current.groupIds.length && groups.every((g) => current.groupIds.includes(g));
  const change = {
    ...(edited.role !== current.role ? { role: edited.role } : {}),
    ...(sameGroups ? {} : { groupIds: groups }),
  };
  return Object.keys(change).length === 0 ? null : change;
}

/** Fleet managers pick only among their own groups; owners and admins among all. */
export function assignableGroups<T extends { groupId: string }>(
  groups: readonly T[],
  myRole: OrgRole,
  myGroupIds: readonly string[],
): T[] {
  return managesOrg(myRole) ? [...groups] : groups.filter((g) => myGroupIds.includes(g.groupId));
}

/**
 * Whether the caller must put an invited or edited member in at least one group: fleet managers do, since
 * drivers and viewers in no group are for the owner and admins only (the server refuses the rest).
 */
export function needsGroup(kind: OrgKind, myRole: OrgRole): boolean {
  return kind === "fleet" && !managesOrg(myRole);
}

/** Workshop code lengths offered on the screen, in hours (the server allows up to 7 days by default). */
export const SERVICE_DURATIONS = [24, 72, 168] as const;

/** A car's title for a list: make, model and year when known, else its device id. */
export function carTitle(d: Pick<OrgDevice, "vehicle" | "deviceId">): string {
  const parts = [d.vehicle?.make, d.vehicle?.model, d.vehicle?.year].filter(
    (v) => v !== null && v !== undefined,
  );
  return parts.length > 0 ? parts.join(" ") : d.deviceId;
}

export interface GateDeps {
  stepUp: StepUpAuthenticator;
  serverStepUp?: ServerStepUp;
}

type Gate = { ok: true; stepUpProof?: string } | { ok: false; error: OrgErrorKey };

/**
 * The phone's own gate, then the server proof for `purpose` (the server always asks for one when a car is
 * shared). A session without a step-up key is asked to sign in again.
 */
async function gate(
  deps: GateDeps,
  purpose: string,
  prompt: { message: string; cancelLabel: string },
): Promise<Gate> {
  const local = await deps.stepUp.authenticate(prompt);
  if (!local.ok) return { ok: false, error: local.reason === "cancelled" ? "step_up_cancelled" : "step_up" };
  if (!deps.serverStepUp) return { ok: true };
  const proof = await deps.serverStepUp.proof(purpose);
  if (proof.ok) return { ok: true, stepUpProof: proof.proof };
  if (proof.error === "network") return { ok: false, error: "network" };
  if (proof.error === "rate_limited") return { ok: false, error: "rate_limited" };
  if (proof.error === "no_session") return { ok: false, error: "no_session" };
  if (proof.error === "not_enrolled") return { ok: false, error: "sign_in_again" };
  return { ok: false, error: "step_up" };
}

type Result<T> = { ok: true; value: T } | { ok: false; error: OrgErrorKey };

async function guarded<T>(
  deps: GateDeps,
  purpose: string,
  prompt: { message: string; cancelLabel: string },
  call: (o: { stepUpProof?: string }) => Promise<T>,
): Promise<Result<T>> {
  const g = await gate(deps, purpose, prompt);
  if (!g.ok) return g;
  try {
    return { ok: true, value: await call(g.stepUpProof === undefined ? {} : { stepUpProof: g.stepUpProof }) };
  } catch (err) {
    return { ok: false, error: orgErrorOf(err) };
  }
}

export type OrgFlowDeps = GateDeps & {
  api: Pick<OrgsApi, "createInvite" | "addDevice" | "createServiceToken" | "setEngine" | "transfer">;
};

/**
 * The owner hands the organization to an admin after the phone's gate (step-up `org:<orgId>:transfer`); the
 * caller becomes an admin.
 */
export function transferOrg(
  deps: OrgFlowDeps,
  orgId: string,
  memberId: string,
  prompt: { message: string; cancelLabel: string },
): Promise<Result<OrgDetail>> {
  return guarded(deps, stepUpOrgTransferPurpose(orgId), prompt, (o) => deps.api.transfer(orgId, memberId, o));
}

/** Invites a member after the phone's gate (step-up `org:<orgId>:invite`). */
export function inviteMember(
  deps: OrgFlowDeps,
  orgId: string,
  draft: { role: OrgRole; groupIds: string[]; label: string },
  prompt: { message: string; cancelLabel: string },
): Promise<Result<CreatedOrgInvite>> {
  const label = draft.label.trim().slice(0, 40);
  const body = {
    role: draft.role,
    ...(draft.groupIds.length > 0 ? { groupIds: [...new Set(draft.groupIds)] } : {}),
    ...(label.length > 0 ? { label } : {}),
  };
  return guarded(deps, stepUpOrgInvitePurpose(orgId), prompt, (o) => deps.api.createInvite(orgId, body, o));
}

/** Puts the caller's own car in a fleet after the phone's gate (step-up `share:<deviceId>:org:<orgId>`). */
export function addCar(
  deps: OrgFlowDeps,
  orgId: string,
  deviceId: string,
  groupId: string | null,
  prompt: { message: string; cancelLabel: string },
): Promise<Result<OrgDevice>> {
  const body = { deviceId, ...(groupId !== null ? { groupId } : {}) };
  return guarded(deps, stepUpSharePurpose(deviceId, { kind: "org", orgId }), prompt, (o) =>
    deps.api.addDevice(orgId, body, o),
  );
}

/** The car owner's single-use workshop code after the phone's gate (step-up `share:<deviceId>:workshop`). */
export function makeServiceCode(
  deps: OrgFlowDeps,
  deviceId: string,
  hours: (typeof SERVICE_DURATIONS)[number],
  prompt: { message: string; cancelLabel: string },
): Promise<Result<CreatedServiceToken>> {
  return guarded(deps, stepUpSharePurpose(deviceId, { kind: "workshop" }), prompt, (o) =>
    deps.api.createServiceToken(deviceId, { durationHours: hours }, o),
  );
}

/**
 * The car's owner turns remote engine start on or off for one member on one car, after the phone's gate
 * (step-up `share:<deviceId>:engine:<memberId>`). Turning it off needs the gate too: it is a change to who
 * controls the car.
 */
export function setEngine(
  deps: OrgFlowDeps,
  orgId: string,
  deviceId: string,
  memberId: string,
  allowed: boolean,
  prompt: { message: string; cancelLabel: string },
): Promise<Result<OrgDevice>> {
  return guarded(deps, stepUpSharePurpose(deviceId, { kind: "engine", memberId }), prompt, (o) =>
    deps.api.setEngine(orgId, deviceId, { memberId, allowed }, o),
  );
}

/**
 * Whether the organization screen tells this member that the fleet sees where their car is (owner decision
 * 2026-12): drivers of a fleet, whose car's position the fleet's owners and admins, and the managers,
 * supervisors and viewers of their group, can read with a LOCATE (audited; list views show it only to the
 * driver) while the car's owner has location consent on. Workshops never see a position.
 */
export function showsFleetLocationNotice(kind: OrgKind, role: OrgRole): boolean {
  return kind === "fleet" && role === "driver";
}
