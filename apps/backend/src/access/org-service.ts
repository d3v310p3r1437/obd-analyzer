import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlEncode, hexToBytes, utf8Encode } from "@obda/core";
import type { CommandCode } from "@obda/protocol";
import { z } from "zod";
import type { AuthContext } from "../auth/session-service.js";
import type { OrgPolicy } from "../config.js";
import { deviceIdSchema } from "../devices/claim-code.js";
import type { DeviceRecord, DeviceRepository, TelemetryStore } from "../ports/devices.js";
import type {
  DeviceLinkEndReason,
  OrgAuditEntry,
  OrgAuditEvent,
  OrgAuditStore,
  OrgDeviceLinkRecord,
  OrgGroupRecord,
  OrgMemberInviteRecord,
  OrgMemberRecord,
  OrgRecord,
  OrgStore,
  ServiceTokenRecord,
} from "../ports/orgs.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, keyedHash, randomToken, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { uuidSchema } from "../shared/schemas.js";
import type { RecordStore } from "../sync/record-store.js";
import type { AccessKidHooks, ActiveShareKey, EffectiveAccess } from "./access-service.js";
import {
  COMMAND_PERMISSION,
  ORG_ASSIGNABLE,
  ORG_KINDS,
  ORG_KIND_ROLES,
  ORG_ROLES,
  ORG_SEES_ALL,
  type OrgKind,
  type KidRole,
  type OrgRole,
  type Permission,
  kidRoleForOrg,
  orgMatrixRole,
  roleAllows,
} from "./roles.js";

const HOUR = 3_600_000;
const EXPIRY_PAGE = 100;
const EXPIRY_MAX_PAGES = 10;
const AUDIT_PAGE = 100;
/** `org_` / `svc_` + 32 random bytes in base64url (crypto.randomToken). */
const ORG_TOKEN_FORMAT = /^org_[A-Za-z0-9_-]{43}$/;
const SERVICE_TOKEN_FORMAT = /^svc_[A-Za-z0-9_-]{43}$/;
const COMMANDS: readonly CommandCode[] = Object.keys(COMMAND_PERMISSION) as CommandCode[];

const nameSchema = z.string().trim().min(1).max(80);
const groupIdsSchema = z.array(uuidSchema).max(50);

export const createOrgSchema = z.strictObject({ kind: z.enum(ORG_KINDS), name: nameSchema });
export const createOrgInviteSchema = z.strictObject({
  role: z.enum(ORG_ROLES),
  groupIds: groupIdsSchema.optional(),
  label: z.string().trim().min(1).max(40).optional(),
});
export const updateMemberSchema = z
  .strictObject({ role: z.enum(ORG_ROLES).optional(), groupIds: groupIdsSchema.optional() })
  .refine((v) => v.role !== undefined || v.groupIds !== undefined, "nothing to change");
export const orgTokenSchema = z.strictObject({ token: z.string().min(1).max(128) });
export const createGroupSchema = z.strictObject({ name: nameSchema });
export const addOrgDeviceSchema = z.strictObject({
  deviceId: z.string().min(1).max(64),
  groupId: uuidSchema.optional(),
});
export const moveOrgDeviceSchema = z.strictObject({ groupId: uuidSchema.nullable() });
export const setEngineSchema = z.strictObject({ memberId: uuidSchema, allowed: z.boolean() });
export const transferOrgSchema = z.strictObject({ memberId: uuidSchema });
export const createServiceTokenSchema = z.strictObject({
  durationHours: z.number().int().min(1).max(8760).optional(),
});

/**
 * The kid-table `user_id` of one membership as earlier versions gave each member their own key: `m_` and the
 * member's 16 UUID bytes in base64url. No longer on cars (fleets hold one key per role class, `orgKeySubject`);
 * kept so tests and old tables can name a revoked member row.
 */
export function memberSubject(memberId: string): string {
  return `m_${base64urlEncode(hexToBytes(memberId.replaceAll("-", "")))}`;
}

/** The two keys a fleet holds on a car: commands without engine start, and engine start. */
export type OrgKeyClass = "base" | "engine";

/**
 * The kid-table `user_id` of a fleet's key of one class on one car link: `ob` (base) or `oe` (engine) and the
 * first 16 bytes of SHA-256 over the link id and class, in base64url (24 characters, like `g_…`). A new link
 * (the car taken out and put back) gets new keys: the device never un-revokes a kid.
 */
export function orgKeySubject(linkId: string, cls: OrgKeyClass): string {
  const digest = sha256(utf8Encode(`obda-org-kid|${linkId}|${cls}`)).slice(0, 16);
  return `${cls === "engine" ? "oe" : "ob"}${base64urlEncode(digest)}`;
}

/** One of a fleet's (at most two) keys on one car, before the per-car key slots are counted. */
export interface OrgKeyCandidate extends ActiveShareKey {
  keyClass: OrgKeyClass;
  /** The members who sign with it (the server still decides and audits each of them per command). */
  memberIds: string[];
}

/** What the access service needs from organizations to decide a command and fill the kid table. */
export interface OrgAccessSource {
  /** The caller's remote access to the car through an organization, or null. */
  resolveMember(userId: string, device: DeviceRecord): Promise<OrgCarAccess | null>;
  /**
   * The fleet's keys on the car: one for the members who send commands without engine start (role `driver`
   * when any of them may lock/unlock, else `viewer`), one for those the car's owner allowed engine start
   * (`owner`); each only while it has a member.
   */
  deviceKeys(device: DeviceRecord): Promise<OrgKeyCandidate[]>;
}

/** Organization access to one car for commands; `access` is null when the role sends no command. */
export type OrgCarAccess = EffectiveAccess & { memberId: string };

/** Counts the keys a car holds already (owner's shares first, then organization members). */
export interface KeySlots {
  activeShareKeys(device: DeviceRecord): Promise<ActiveShareKey[]>;
}

export interface OrgSummaryView {
  orgId: string;
  kind: OrgKind;
  name: string;
  memberId: string;
  role: OrgRole;
  createdAt: number;
}

export interface OrgDetailView extends OrgSummaryView {
  groups: { groupId: string; name: string }[];
  /** The caller's groups (owners and admins see every car anyway). */
  groupIds: string[];
  memberCount: number;
  deviceCount: number;
}

export interface MemberView {
  memberId: string;
  role: OrgRole;
  groupIds: string[];
  label: string | null;
  createdAt: number;
  you: boolean;
}

export interface OrgInviteView {
  inviteId: string;
  role: OrgRole;
  groupIds: string[];
  label: string | null;
  createdAt: number;
  expiresAt: number;
}

/** One car of an organization as one member may see it. Fields the role may not read are left out. */
export interface OrgDeviceView {
  linkId: string;
  kind: "fleet" | "service";
  deviceId: string;
  groupId: string | null;
  vehicle: { make: string | null; model: string | null; year: number | null } | null;
  status: DeviceRecord["status"];
  /** The car owner allows its position to be read (the remote screen's LOCATE). */
  locationConsent: boolean;
  lastSeenAt: number | null;
  /** Service links end here. */
  expiresAt: number | null;
  /** The commands the caller may send to this car (needs a key slot on the car). */
  commands: CommandCode[];
  /** False when the role sends commands but the car's key slots are full (`no_key_slot`). */
  keySlot: boolean;
  /** Members the car's owner allowed engine start/stop; shown to the car's owner, owners and admins. */
  engineMemberIds?: string[];
  latest: OrgTelemetryView | null;
}

export interface OrgTelemetryView {
  ts: number;
  speedKmh: number | null;
  motion: boolean | null;
  ignition?: boolean;
  batteryMv?: number;
  coolantC?: number | null;
  dtcs?: string[] | null;
  latE7?: number | null;
  lonE7?: number | null;
}

/** The car owner's view of workshops that can see the car, and codes not yet used. */
export interface ServiceAccessView {
  links: { linkId: string; orgId: string; orgName: string; createdAt: number; expiresAt: number | null }[];
  tokens: { tokenId: string; durationHours: number; createdAt: number; expiresAt: number }[];
}

/** One person of a fleet who holds a key on the car, as its owner sees them. */
export interface CarKeyHolderView {
  memberId: string;
  role: OrgRole;
  /** The organization's own name for the person. */
  label: string | null;
  /** What they may send to this car (role and the owner's engine switch). */
  commands: CommandCode[];
  /** The owner's engine switch is on for them. */
  engineAllowed: boolean;
  /** Their role can get the engine switch (fleet managers and drivers). */
  engineEligible: boolean;
  /** False when the car's key slots are full (their commands answer `no_key_slot`). */
  keySlot: boolean;
}

/** The car owner's view of the fleet their car is in (docs/specs/access-control.md §6.8). */
export interface CarOrgView {
  linkId: string;
  orgId: string;
  orgName: string;
  groupId: string | null;
  groupName: string | null;
  createdAt: number;
  /** The car owner's own role in the organization; null when they are not a member. */
  yourRole: OrgRole | null;
  keyHolders: CarKeyHolderView[];
}

export interface OrgMembershipExport {
  orgId: string;
  kind: OrgKind;
  name: string;
  role: OrgRole;
  createdAt: number;
}

export interface OrgServiceDeps {
  store: OrgStore;
  audit: OrgAuditStore;
  devices: DeviceRepository;
  telemetry?: Pick<TelemetryStore, "latest">;
  records: Pick<RecordStore, "get">;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: OrgPolicy;
  slots: KeySlots;
  kidSync?: AccessKidHooks;
}

interface Membership {
  org: OrgRecord;
  member: OrgMemberRecord;
}

/**
 * Organizations (docs/specs/access-control.md §6): a fleet (company cars, groups, dispatchers, drivers) or a
 * workshop (staff who look at customers' cars while the customer allows it).
 *
 * The car's owner stays its owner: they put the car in a fleet, choose who may start its engine and can take
 * it out again; the organization decides who of its members works with which group of cars. A member's key
 * on a car takes one of the car's key slots, shared with the owner's family shares (kid table, §3). Every
 * change is audited; a non-member gets a 404 for everything of the organization.
 */
export class OrgService implements OrgAccessSource {
  constructor(private readonly deps: OrgServiceDeps) {}

  attachKidSync(hooks: AccessKidHooks): void {
    this.deps.kidSync = hooks;
  }

  get enabled(): boolean {
    return this.deps.policy.enabled;
  }

  // --- access source -------------------------------------------------------------------------------------

  async resolveMember(userId: string, device: DeviceRecord): Promise<OrgCarAccess | null> {
    if (!this.enabled) return null;
    const link = await this.fleetLink(device);
    if (link === null) return null;
    const memberships = await this.deps.store.listOpenMembershipsForUser(userId);
    const member = memberships.find((m) => m.orgId === link.orgId);
    if (member === undefined || !(await this.orgOpen(member.orgId))) return null;
    const key = this.keyFor(member, link);
    if (key === null) return null;
    return {
      role: orgMatrixRole(member.role),
      kidRole: key.kidRole,
      keySubject: key.keySubject,
      engineAllowed: key.engineAllowed,
      locationAllowed: roleAllows(orgMatrixRole(member.role), "location.read"),
      grant: null,
      memberId: member.id,
    };
  }

  async deviceKeys(device: DeviceRecord): Promise<OrgKeyCandidate[]> {
    if (!this.enabled) return [];
    const link = await this.fleetLink(device);
    if (link === null || !(await this.orgOpen(link.orgId))) return [];
    const base: string[] = [];
    const engine: string[] = [];
    let baseRole: KidRole = "viewer";
    for (const m of await this.deps.store.listMembers(link.orgId)) {
      if (m.endedAt !== null) continue;
      const key = this.keyFor(m, link);
      if (key === null) continue;
      if (key.keyClass === "engine") {
        engine.push(m.id);
      } else {
        base.push(m.id);
        if (key.kidRole === "driver") baseRole = "driver";
      }
    }
    const out: OrgKeyCandidate[] = [];
    if (base.length > 0) {
      out.push({
        keySubject: orgKeySubject(link.id, "base"),
        kidRole: baseRole,
        keyClass: "base",
        memberIds: base,
      });
    }
    if (engine.length > 0) {
      out.push({
        keySubject: orgKeySubject(link.id, "engine"),
        kidRole: "owner",
        keyClass: "engine",
        memberIds: engine,
      });
    }
    return out;
  }

  // --- organizations -------------------------------------------------------------------------------------

  async create(auth: AuthContext, input: z.output<typeof createOrgSchema>): Promise<OrgDetailView> {
    this.requireEnabled();
    const { store, policy, clock } = this.deps;
    const owned = (await store.listOpenMembershipsForUser(auth.userId)).filter((m) => m.role === "owner");
    if (owned.length >= policy.maxOrgsPerUser) throw conflict("too_many_orgs");
    const now = clock.now();
    const org: OrgRecord = {
      id: randomUuid(),
      kind: input.kind,
      name: input.name,
      createdBy: auth.userId,
      createdAt: now,
      closedAt: null,
    };
    const owner: OrgMemberRecord = {
      id: randomUuid(),
      orgId: org.id,
      userId: auth.userId,
      role: "owner",
      groupIds: [],
      label: null,
      createdAt: now,
      endedAt: null,
      endReason: null,
      inviteId: null,
    };
    await this.append(true, this.entry("org_created", auth, org.id, { memberId: owner.id, role: "owner" }));
    await store.createOrg(org, owner);
    this.deps.logger.info("organization created", { orgId: org.id, kind: org.kind });
    return this.detail({ org, member: owner });
  }

  async listMine(userId: string): Promise<OrgSummaryView[]> {
    if (!this.enabled) return [];
    const out: OrgSummaryView[] = [];
    for (const m of await this.deps.store.listOpenMembershipsForUser(userId)) {
      const org = await this.deps.store.getOrg(m.orgId);
      if (org && org.closedAt === null) out.push(summary(org, m));
    }
    return out;
  }

  async get(userId: string, rawOrgId: string): Promise<OrgDetailView> {
    return this.detail(await this.membership(userId, rawOrgId));
  }

  /** The owner closes the organization: every membership and car link ends, keys leave the cars. */
  async close(auth: AuthContext, rawOrgId: string): Promise<void> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (member.role !== "owner") throw forbidden();
    const { store, clock } = this.deps;
    if (!(await store.closeOrg(org.id, clock.now()))) throw notFound();
    await this.append(false, this.entry("org_closed", auth, org.id, {}));
    const touched = await this.endEverything(org.id, "org_closed");
    this.deps.logger.info("organization closed", { orgId: org.id });
    await this.syncDevices(touched);
  }

  async auditLog(userId: string, rawOrgId: string): Promise<OrgAuditEntry[]> {
    const { org, member } = await this.membership(userId, rawOrgId);
    if (!roleAllows(orgMatrixRole(member.role), "audit.read") || !ORG_SEES_ALL.has(member.role)) {
      throw forbidden();
    }
    return this.deps.audit.listForOrg(org.id, AUDIT_PAGE);
  }

  /**
   * The owner hands the organization to one of its admins: the admin becomes owner, the caller admin. The
   * route asks for a step-up made for `org:<org>:transfer`. Audited (`ownership_transferred`). Invites the
   * caller made that an admin may not hand out are cancelled; cars the caller owns stay (an admin may hold
   * cars in the fleet).
   */
  async transferOwnership(
    auth: AuthContext,
    rawOrgId: string,
    input: z.output<typeof transferOrgSchema>,
  ): Promise<OrgDetailView> {
    const { org, member: me } = await this.membership(auth.userId, rawOrgId);
    if (me.role !== "owner") throw forbidden();
    const target = await this.memberOf(org.id, input.memberId);
    if (target.id === me.id) throw badRequest("not_an_admin");
    if (target.role !== "admin") throw badRequest("not_an_admin");
    // Audited before anything changes: no ownership moves without its audit line.
    await this.append(
      true,
      this.entry("ownership_transferred", auth, org.id, {
        memberId: target.id,
        role: "owner",
        detail: `from=${me.id}`,
      }),
    );
    // The new owner first: a failure in between leaves two owners, never none.
    if (!(await this.deps.store.updateMember(target.id, "owner", target.groupIds))) throw notFound();
    if (!(await this.deps.store.updateMember(me.id, "admin", me.groupIds))) throw notFound();
    const demoted: OrgMemberRecord = { ...me, role: "admin" };
    await this.afterAuthorityChange(auth, org.id, demoted, false, []);
    this.deps.logger.info("organization ownership transferred", { orgId: org.id });
    return this.detail({ org, member: demoted });
  }

  // --- members -------------------------------------------------------------------------------------------

  async listMembers(userId: string, rawOrgId: string): Promise<MemberView[]> {
    const { org, member } = await this.membership(userId, rawOrgId);
    if (ORG_ASSIGNABLE[member.role].length === 0) throw forbidden();
    return (await this.deps.store.listMembers(org.id))
      .filter((m) => m.endedAt === null && this.manages(member, m, true))
      .map((m) => memberView(m, userId));
  }

  async createInvite(
    auth: AuthContext,
    rawOrgId: string,
    input: z.output<typeof createOrgInviteSchema>,
  ): Promise<OrgInviteView & { token: string }> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    const { store, limiter, clock, policy } = this.deps;
    const groupIds = await this.checkAssignment(org, member, input.role, input.groupIds ?? []);
    const rate = await limiter.hit(`org-invite:${org.id}`, policy.maxInvitesPerHour, HOUR);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    const now = clock.now();
    const open = (await store.listMembers(org.id)).filter((m) => m.endedAt === null).length;
    const pending = (await store.listMemberInvites(org.id)).filter((i) => isOpenInvite(i, now)).length;
    if (open + pending >= policy.maxMembersPerOrg) throw conflict("too_many_members");
    const token = randomToken("org");
    const invite: OrgMemberInviteRecord = {
      id: randomUuid(),
      orgId: org.id,
      createdBy: auth.userId,
      tokenHash: keyedHash(this.deps.keys.share, "org-invite", token),
      role: input.role,
      groupIds,
      label: input.label ?? null,
      createdAt: now,
      expiresAt: now + policy.inviteTtlMs,
      acceptedAt: null,
      acceptedBy: null,
      cancelledAt: null,
    };
    // Audited before the invite exists: no token is handed out without its audit line.
    await this.append(
      true,
      this.entry("member_invited", auth, org.id, { role: input.role, detail: `invite=${invite.id}` }),
    );
    await store.putMemberInvite(invite);
    return { ...inviteView(invite), token };
  }

  async listInvites(userId: string, rawOrgId: string): Promise<OrgInviteView[]> {
    const { org, member } = await this.membership(userId, rawOrgId);
    if (ORG_ASSIGNABLE[member.role].length === 0) throw forbidden();
    const now = this.deps.clock.now();
    return (await this.deps.store.listMemberInvites(org.id))
      .filter((i) => isOpenInvite(i, now) && this.mayHandOut(member, i.role, i.groupIds))
      .map(inviteView);
  }

  async cancelInvite(auth: AuthContext, rawOrgId: string, rawInviteId: string): Promise<void> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    const id = parseId(rawInviteId);
    const invite = await this.deps.store.getMemberInvite(id);
    if (!invite || invite.orgId !== org.id || !this.mayHandOut(member, invite.role, invite.groupIds)) {
      throw notFound();
    }
    if (!(await this.deps.store.cancelMemberInvite(invite.id, this.deps.clock.now()))) throw notFound();
    await this.append(
      false,
      this.entry("member_invite_cancelled", auth, org.id, {
        role: invite.role,
        detail: `invite=${invite.id}`,
      }),
    );
  }

  async accept(auth: AuthContext, input: z.output<typeof orgTokenSchema>): Promise<OrgDetailView> {
    this.requireEnabled();
    const { store, limiter, clock, policy, keys } = this.deps;
    // Every try counts; unknown, used, cancelled and expired invites look alike.
    const rate = await limiter.hit(`org-accept:${auth.userId}`, policy.maxAcceptsPerHour, HOUR);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    if (!ORG_TOKEN_FORMAT.test(input.token)) throw notFound();
    const now = clock.now();
    const invite = await store.getMemberInviteByTokenHash(keyedHash(keys.share, "org-invite", input.token));
    if (!invite || !isOpenInvite(invite, now)) throw notFound();
    const org = await store.getOrg(invite.orgId);
    if (!org || org.closedAt !== null) throw notFound();
    const members = (await store.listMembers(org.id)).filter((m) => m.endedAt === null);
    // The invite speaks for whoever made it: it holds only while they are still a member who may hand out
    // this role for these groups (someone removed or demoted since cannot still let people in).
    const creator = members.find((m) => m.userId === invite.createdBy);
    if (creator === undefined || !this.mayHandOut(creator, invite.role, invite.groupIds)) throw notFound();
    if (members.some((m) => m.userId === auth.userId)) throw conflict("already_member");
    if (members.length >= policy.maxMembersPerOrg) throw conflict("too_many_members");
    const live = new Set((await store.listGroups(org.id)).map((g) => g.id));
    const member: OrgMemberRecord = {
      id: randomUuid(),
      orgId: org.id,
      userId: auth.userId,
      role: invite.role,
      groupIds: invite.groupIds.filter((g) => live.has(g)),
      label: invite.label,
      createdAt: now,
      endedAt: null,
      endReason: null,
      inviteId: invite.id,
    };
    // The store re-checks the invite's end and the member count and stores in one step.
    if (!(await store.acceptMemberInvite(invite.id, member, policy.maxMembersPerOrg))) {
      const again = await store.getMemberInvite(invite.id);
      if (again === null || !isOpenInvite(again, clock.now())) throw notFound();
      const open = (await store.listMembers(org.id)).filter((m) => m.endedAt === null);
      if (open.some((m) => m.userId === auth.userId)) throw conflict("already_member");
      throw conflict("too_many_members");
    }
    await this.append(
      false,
      this.entry("member_joined", auth, org.id, { memberId: member.id, role: member.role }),
    );
    this.deps.logger.info("organization member joined", { orgId: org.id, memberId: member.id });
    await this.syncDevices(await this.devicesOfGroups(org.id, member.groupIds));
    return this.detail({ org, member });
  }

  async updateMember(
    auth: AuthContext,
    rawOrgId: string,
    rawMemberId: string,
    input: z.output<typeof updateMemberSchema>,
  ): Promise<MemberView> {
    const { org, member: me } = await this.membership(auth.userId, rawOrgId);
    const target = await this.memberOf(org.id, rawMemberId);
    if (target.id === me.id || !this.manages(me, target, false)) throw forbidden();
    const role = input.role ?? target.role;
    const groupIds = await this.checkAssignment(org, me, role, input.groupIds ?? target.groupIds);
    if (!(await this.deps.store.updateMember(target.id, role, groupIds))) throw notFound();
    await this.append(
      false,
      this.entry("member_updated", auth, org.id, {
        memberId: target.id,
        role,
        detail: `from=${target.role};groups=${groupIds.length}`,
      }),
    );
    const updated: OrgMemberRecord = { ...target, role, groupIds };
    const touched = await this.devicesOfGroups(org.id, [...target.groupIds, ...groupIds]);
    // A new role starts without the car owners' engine switches: they chose them for the old one.
    if (role !== target.role) touched.push(...(await this.removeEngineFor(org.id, target.id)));
    await this.afterAuthorityChange(auth, org.id, updated, false, touched);
    return memberView(updated, auth.userId);
  }

  /** Someone who manages the member removes them, or the member leaves. The last owner cannot leave. */
  async removeMember(auth: AuthContext, rawOrgId: string, rawMemberId: string): Promise<void> {
    const { org, member: me } = await this.membership(auth.userId, rawOrgId);
    const target = await this.memberOf(org.id, rawMemberId);
    const leaving = target.id === me.id;
    if (!leaving && !this.manages(me, target, false)) throw forbidden();
    if (target.role === "owner") {
      const owners = (await this.deps.store.listMembers(org.id)).filter(
        (m) => m.endedAt === null && m.role === "owner",
      );
      if (owners.length <= 1) throw conflict("last_owner");
    }
    const reason = leaving ? "left" : "removed";
    if (!(await this.deps.store.endMember(target.id, this.deps.clock.now(), reason))) throw notFound();
    await this.append(
      false,
      this.entry(leaving ? "member_left" : "member_removed", auth, org.id, {
        memberId: target.id,
        role: target.role,
      }),
    );
    const touched = await this.devicesOfGroups(org.id, target.groupIds);
    touched.push(...(await this.removeEngineFor(org.id, target.id)));
    await this.afterAuthorityChange(auth, org.id, target, true, touched);
  }

  // --- groups --------------------------------------------------------------------------------------------

  async createGroup(
    auth: AuthContext,
    rawOrgId: string,
    input: z.output<typeof createGroupSchema>,
  ): Promise<{ groupId: string; name: string }> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (!ORG_SEES_ALL.has(member.role)) throw forbidden();
    if (org.kind !== "fleet") throw badRequest("not_a_fleet");
    const groups = await this.deps.store.listGroups(org.id);
    if (groups.length >= this.deps.policy.maxGroupsPerOrg) throw conflict("too_many_groups");
    const group: OrgGroupRecord = {
      id: randomUuid(),
      orgId: org.id,
      name: input.name,
      createdAt: this.deps.clock.now(),
      deletedAt: null,
    };
    await this.deps.store.putGroup(group);
    await this.append(false, this.entry("group_created", auth, org.id, { detail: `group=${group.id}` }));
    return { groupId: group.id, name: group.name };
  }

  /** Deletes a group: its cars stay in the organization without a group, members lose it. */
  async deleteGroup(auth: AuthContext, rawOrgId: string, rawGroupId: string): Promise<void> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (!ORG_SEES_ALL.has(member.role)) throw forbidden();
    const groupId = parseId(rawGroupId);
    const { store, clock } = this.deps;
    const group = (await store.listGroups(org.id)).find((g) => g.id === groupId);
    if (group === undefined || !(await store.deleteGroup(group.id, clock.now()))) throw notFound();
    await this.append(false, this.entry("group_deleted", auth, org.id, { detail: `group=${group.id}` }));
    const touched = await this.devicesOfGroups(org.id, [group.id]);
    for (const l of await store.listDeviceLinks(org.id)) {
      if (l.endedAt === null && l.groupId === group.id) {
        await store.updateDeviceLink(l.id, null, l.engineMemberIds);
      }
    }
    for (const m of await store.listMembers(org.id)) {
      if (m.endedAt === null && m.groupIds.includes(group.id)) {
        await store.updateMember(
          m.id,
          m.role,
          m.groupIds.filter((g) => g !== group.id),
        );
      }
    }
    await this.syncDevices(touched);
  }

  // --- cars ----------------------------------------------------------------------------------------------

  /** The car's owner, an owner or admin of the fleet, puts their car in it. */
  async addDevice(
    auth: AuthContext,
    rawOrgId: string,
    input: z.output<typeof addOrgDeviceSchema>,
  ): Promise<OrgDeviceView> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (org.kind !== "fleet") throw badRequest("not_a_fleet");
    if (!ORG_SEES_ALL.has(member.role)) throw forbidden();
    const device = await this.ownedDevice(auth.userId, input.deviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    if (device.status !== "active") throw conflict("device_inactive");
    const groupId = input.groupId ?? null;
    if (groupId !== null) await this.group(org.id, groupId);
    const { store, clock, policy } = this.deps;
    const links = (await store.listDeviceLinks(org.id)).filter((l) => l.endedAt === null);
    if (links.length >= policy.maxDevicesPerOrg) throw conflict("too_many_devices");
    const link: OrgDeviceLinkRecord = {
      id: randomUuid(),
      orgId: org.id,
      kind: "fleet",
      deviceId: device.id,
      bindingId: binding.id,
      ownerUserId: binding.userId,
      groupId,
      engineMemberIds: [],
      createdBy: auth.userId,
      createdAt: clock.now(),
      expiresAt: null,
      endedAt: null,
      endReason: null,
    };
    // A link of an earlier ownership period may still be open: it no longer counts, so it is closed here.
    for (const l of await store.listOpenLinksForDevice(device.id)) {
      if (l.bindingId !== binding.id) await store.endDeviceLink(l.id, clock.now(), "removed");
    }
    await this.append(
      true,
      this.entry("device_added", auth, org.id, {
        deviceId: device.id,
        bindingId: binding.id,
        detail: groupId === null ? null : `group=${groupId}`,
      }),
    );
    if (!(await store.addDeviceLink(link))) throw conflict("already_in_fleet");
    await this.syncDevices([device.id]);
    return this.deviceView(org, member, link, device);
  }

  async listDevices(userId: string, rawOrgId: string): Promise<OrgDeviceView[]> {
    const { org, member } = await this.membership(userId, rawOrgId);
    const out: OrgDeviceView[] = [];
    for (const l of await this.deps.store.listDeviceLinks(org.id)) {
      const device = await this.deps.devices.get(l.deviceId);
      if (!device || !this.isOpenLink(l, device) || !this.sees(member, l)) continue;
      out.push(await this.deviceView(org, member, l, device));
    }
    return out;
  }

  async getDevice(userId: string, rawOrgId: string, rawDeviceId: string): Promise<OrgDeviceView> {
    const { org, member } = await this.membership(userId, rawOrgId);
    const { link, device } = await this.linkOf(org.id, rawDeviceId);
    if (!this.sees(member, link)) throw notFound();
    return this.deviceView(org, member, link, device);
  }

  async moveDevice(
    auth: AuthContext,
    rawOrgId: string,
    rawDeviceId: string,
    input: z.output<typeof moveOrgDeviceSchema>,
  ): Promise<OrgDeviceView> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (!ORG_SEES_ALL.has(member.role)) throw forbidden();
    const { link, device } = await this.linkOf(org.id, rawDeviceId);
    if (link.kind !== "fleet") throw notFound();
    if (input.groupId !== null) await this.group(org.id, input.groupId);
    if (!(await this.deps.store.updateDeviceLink(link.id, input.groupId, link.engineMemberIds))) {
      throw notFound();
    }
    await this.append(
      false,
      this.entry("device_moved", auth, org.id, {
        deviceId: device.id,
        bindingId: link.bindingId,
        detail: `group=${input.groupId ?? "none"}`,
      }),
    );
    await this.syncDevices([device.id]);
    return this.deviceView(org, member, { ...link, groupId: input.groupId }, device);
  }

  /**
   * Takes a car out of the organization: the car's owner (also without being a member), or an owner or
   * admin of the organization. A workshop's service link ends the same way.
   */
  async removeDevice(auth: AuthContext, rawOrgId: string, rawDeviceId: string): Promise<void> {
    const orgId = parseId(rawOrgId);
    const { link, device } = await this.linkOf(orgId, rawDeviceId);
    const carOwner = device.binding?.userId === auth.userId;
    if (!carOwner) {
      const { member } = await this.membership(auth.userId, orgId);
      if (!ORG_SEES_ALL.has(member.role)) throw forbidden();
    }
    if (!(await this.deps.store.endDeviceLink(link.id, this.deps.clock.now(), "removed"))) throw notFound();
    await this.append(
      false,
      this.entry(link.kind === "fleet" ? "device_removed" : "service_ended", auth, orgId, {
        deviceId: device.id,
        bindingId: link.bindingId,
      }),
    );
    if (link.kind === "fleet") await this.syncDevices([device.id]);
  }

  /**
   * The car's owner (only they) lets one fleet manager or driver of the organization start and stop the
   * engine of this car, or takes it back. The device checks the key's role again (`owner` for engine).
   */
  async setEngine(
    auth: AuthContext,
    rawOrgId: string,
    rawDeviceId: string,
    input: z.output<typeof setEngineSchema>,
  ): Promise<OrgDeviceView> {
    this.requireEnabled();
    const orgId = parseId(rawOrgId);
    const { link, device } = await this.linkOf(orgId, rawDeviceId);
    if (device.binding?.userId !== auth.userId || link.kind !== "fleet") throw notFound();
    if (!this.deps.policy.engineForMembers && input.allowed) throw badRequest("engine_sharing_disabled");
    const target = await this.memberOf(orgId, input.memberId);
    if (input.allowed && !roleAllows(orgMatrixRole(target.role), "remote.engine")) {
      throw badRequest("engine_not_for_role");
    }
    const next = input.allowed
      ? [...new Set([...link.engineMemberIds, target.id])]
      : link.engineMemberIds.filter((m) => m !== target.id);
    if (!(await this.deps.store.updateDeviceLink(link.id, link.groupId, next))) throw notFound();
    await this.append(
      false,
      this.entry("engine_changed", auth, orgId, {
        memberId: target.id,
        role: target.role,
        deviceId: device.id,
        bindingId: link.bindingId,
        detail: `engine=${input.allowed ? "on" : "off"}`,
      }),
    );
    await this.syncDevices([device.id]);
    const org = await this.deps.store.getOrg(orgId);
    if (!org) throw notFound();
    return this.deviceView(org, null, { ...link, engineMemberIds: next }, device, auth.userId);
  }

  /**
   * The car's owner: the fleet their car is in, who of it holds a key on the car and whose engine switch is
   * on. They take the car out with `removeDevice` (also without being a member).
   */
  async listForCarOwner(userId: string, rawDeviceId: string): Promise<CarOrgView[]> {
    if (!this.enabled) return [];
    const device = await this.ownedDevice(userId, rawDeviceId);
    const { store } = this.deps;
    const out: CarOrgView[] = [];
    for (const link of await store.listOpenLinksForDevice(device.id)) {
      if (link.kind !== "fleet" || !this.isOpenLink(link, device)) continue;
      const org = await store.getOrg(link.orgId);
      if (!org || org.closedAt !== null) continue;
      const groups = await store.listGroups(org.id);
      const members = (await store.listMembers(org.id)).filter((m) => m.endedAt === null);
      const slots = await this.deps.slots.activeShareKeys(device);
      const keyHolders: CarKeyHolderView[] = [];
      for (const m of members) {
        const key = this.keyFor(m, link);
        if (key === null) continue;
        const role = orgMatrixRole(m.role);
        keyHolders.push({
          memberId: m.id,
          role: m.role,
          label: m.label,
          commands: COMMANDS.filter((c) => {
            const p = COMMAND_PERMISSION[c];
            return roleAllows(role, p) && (p !== "remote.engine" || key.engineAllowed);
          }),
          engineAllowed: key.engineAllowed,
          engineEligible: roleAllows(role, "remote.engine"),
          keySlot: slots.some((k) => k.keySubject === key.keySubject),
        });
      }
      out.push({
        linkId: link.id,
        orgId: org.id,
        orgName: org.name,
        groupId: link.groupId,
        groupName: groups.find((g) => g.id === link.groupId)?.name ?? null,
        createdAt: link.createdAt,
        yourRole: members.find((m) => m.userId === userId)?.role ?? null,
        keyHolders,
      });
    }
    return out;
  }

  /**
   * The car's ownership period ended (unbind, the owner's account deleted): its fleet and workshop links end
   * and its unused workshop codes are cancelled. The device service syncs the kid table itself.
   */
  async ownershipEnded(
    deviceId: string,
    bindingId: string,
    reason: "owner_changed" | "account_deleted",
  ): Promise<void> {
    const { store, clock } = this.deps;
    for (const l of await store.listOpenLinksForDevice(deviceId)) {
      if (l.bindingId !== bindingId) continue;
      const linkReason: DeviceLinkEndReason = reason === "account_deleted" ? "account_deleted" : "removed";
      if (await store.endDeviceLink(l.id, clock.now(), linkReason)) {
        await this.append(
          false,
          this.entry(l.kind === "fleet" ? "device_ended" : "service_ended", null, l.orgId, {
            deviceId,
            bindingId,
            detail: `reason=${reason}`,
          }),
        );
      }
    }
    for (const t of await store.listServiceTokens(deviceId, bindingId)) {
      if (
        t.redeemedAt === null &&
        t.cancelledAt === null &&
        (await store.cancelServiceToken(t.id, clock.now()))
      ) {
        await this.append(
          false,
          this.entry("service_token_cancelled", null, null, {
            deviceId,
            bindingId,
            detail: `token=${t.id};reason=${reason}`,
          }),
        );
      }
    }
  }

  // --- workshop service access ---------------------------------------------------------------------------

  /** The car's owner makes a single-use code that lets one workshop look at the car for a while. */
  async createServiceToken(
    auth: AuthContext,
    rawDeviceId: string,
    input: z.output<typeof createServiceTokenSchema>,
  ): Promise<{ tokenId: string; token: string; durationHours: number; expiresAt: number }> {
    this.requireEnabled();
    const { store, limiter, clock, policy, keys } = this.deps;
    const device = await this.ownedDevice(auth.userId, rawDeviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    const ttl = input.durationHours === undefined ? policy.serviceDefaultTtlMs : input.durationHours * HOUR;
    if (ttl > policy.serviceMaxTtlMs) throw badRequest("duration_too_long");
    const rate = await limiter.hit(
      `service-token:${auth.userId}:${device.id}`,
      policy.maxInvitesPerHour,
      HOUR,
    );
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    const now = clock.now();
    const open = (await store.listOpenLinksForDevice(device.id)).filter(
      (l) => l.kind === "service" && this.isOpenLink(l, device),
    );
    if (open.length >= policy.maxServiceLinksPerDevice) throw conflict("too_many_service_links");
    const token = randomToken("svc");
    const record: ServiceTokenRecord = {
      id: randomUuid(),
      deviceId: device.id,
      bindingId: binding.id,
      ownerUserId: auth.userId,
      tokenHash: keyedHash(keys.share, "service-token", token),
      linkTtlMs: ttl,
      createdAt: now,
      expiresAt: now + policy.serviceTokenTtlMs,
      redeemedAt: null,
      redeemedByOrg: null,
      cancelledAt: null,
    };
    await this.append(
      true,
      this.entry("service_token_created", auth, null, {
        deviceId: device.id,
        bindingId: binding.id,
        detail: `token=${record.id};hours=${ttl / HOUR}`,
      }),
    );
    await store.putServiceToken(record);
    return { tokenId: record.id, token, durationHours: ttl / HOUR, expiresAt: record.expiresAt };
  }

  async listServiceAccess(userId: string, rawDeviceId: string): Promise<ServiceAccessView> {
    const device = await this.ownedDevice(userId, rawDeviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    const now = this.deps.clock.now();
    const links: ServiceAccessView["links"] = [];
    for (const l of await this.deps.store.listOpenLinksForDevice(device.id)) {
      if (l.kind !== "service" || !this.isOpenLink(l, device)) continue;
      const org = await this.deps.store.getOrg(l.orgId);
      if (!org || org.closedAt !== null) continue;
      links.push({
        linkId: l.id,
        orgId: org.id,
        orgName: org.name,
        createdAt: l.createdAt,
        expiresAt: l.expiresAt,
      });
    }
    const tokens = (await this.deps.store.listServiceTokens(device.id, binding.id))
      .filter((t) => t.redeemedAt === null && t.cancelledAt === null && t.expiresAt > now)
      .map((t) => ({
        tokenId: t.id,
        durationHours: t.linkTtlMs / HOUR,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
      }));
    return { links, tokens };
  }

  /** The car's owner cancels an unused code or ends a workshop's look at the car (by its id). */
  async endServiceAccess(auth: AuthContext, rawDeviceId: string, rawId: string): Promise<void> {
    const device = await this.ownedDevice(auth.userId, rawDeviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    const id = parseId(rawId);
    const { store, clock } = this.deps;
    const link = (await store.listOpenLinksForDevice(device.id)).find(
      (l) => l.id === id && l.kind === "service" && this.isOpenLink(l, device),
    );
    if (link !== undefined) {
      if (!(await store.endDeviceLink(link.id, clock.now(), "removed"))) throw notFound();
      await this.append(
        false,
        this.entry("service_ended", auth, link.orgId, { deviceId: device.id, bindingId: link.bindingId }),
      );
      return;
    }
    const token = (await store.listServiceTokens(device.id, binding.id)).find((t) => t.id === id);
    if (token === undefined || !(await store.cancelServiceToken(token.id, clock.now()))) throw notFound();
    await this.append(
      false,
      this.entry("service_token_cancelled", auth, null, {
        deviceId: device.id,
        bindingId: binding.id,
        detail: `token=${token.id}`,
      }),
    );
  }

  /** A workshop's owner, admin or mechanic redeems the car owner's code: the car shows up for the workshop. */
  async redeemServiceToken(
    auth: AuthContext,
    rawOrgId: string,
    input: z.output<typeof orgTokenSchema>,
  ): Promise<OrgDeviceView> {
    const { org, member } = await this.membership(auth.userId, rawOrgId);
    if (org.kind !== "workshop") throw badRequest("not_a_workshop");
    const { store, limiter, clock, policy, keys } = this.deps;
    const rate = await limiter.hit(`service-redeem:${auth.userId}`, policy.maxAcceptsPerHour, HOUR);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    if (!SERVICE_TOKEN_FORMAT.test(input.token)) throw notFound();
    const now = clock.now();
    const token = await store.getServiceTokenByHash(keyedHash(keys.share, "service-token", input.token));
    if (!token || token.redeemedAt !== null || token.cancelledAt !== null || token.expiresAt <= now) {
      throw notFound();
    }
    const device = await this.deps.devices.get(token.deviceId);
    const binding = device?.binding ?? null;
    if (!device || binding === null || binding.id !== token.bindingId) throw notFound();
    const link: OrgDeviceLinkRecord = {
      id: randomUuid(),
      orgId: org.id,
      kind: "service",
      deviceId: device.id,
      bindingId: binding.id,
      ownerUserId: binding.userId,
      groupId: null,
      engineMemberIds: [],
      createdBy: auth.userId,
      createdAt: now,
      expiresAt: now + token.linkTtlMs,
      endedAt: null,
      endReason: null,
    };
    if (!(await store.redeemServiceToken(token.id, link))) throw conflict("already_in_service");
    await this.append(
      false,
      this.entry("service_started", auth, org.id, {
        deviceId: device.id,
        bindingId: binding.id,
        detail: `token=${token.id};expires=${link.expiresAt}`,
      }),
    );
    return this.deviceView(org, member, link, device);
  }

  // --- jobs and account deletion -------------------------------------------------------------------------

  /** Ends service links past their end. Returns how many ended. */
  async expireDue(): Promise<number> {
    const { store, clock } = this.deps;
    let ended = 0;
    for (let page = 0; page < EXPIRY_MAX_PAGES; page++) {
      const due = await store.listExpiredLinks(clock.now(), EXPIRY_PAGE);
      for (const l of due) {
        if (await store.endDeviceLink(l.id, clock.now(), "expired")) {
          ended += 1;
          await this.append(
            false,
            this.entry("service_expired", null, l.orgId, { deviceId: l.deviceId, bindingId: l.bindingId }),
          );
        }
      }
      if (due.length < EXPIRY_PAGE) break;
    }
    if (ended > 0) this.deps.logger.info("service links expired", { ended });
    return ended;
  }

  /**
   * Account deletion: the user's memberships end; an organization whose only owner they were is closed
   * (its cars leave it). Cars they own are released by the device service, which ends the links with the
   * ownership period.
   */
  async forgetUser(userId: string): Promise<void> {
    const { store, clock } = this.deps;
    const touched = new Set<string>();
    for (const m of await store.listOpenMembershipsForUser(userId)) {
      const members = (await store.listMembers(m.orgId)).filter((x) => x.endedAt === null);
      const owners = members.filter((x) => x.role === "owner");
      if (m.role === "owner" && owners.length === 1 && (await store.closeOrg(m.orgId, clock.now()))) {
        await this.append(false, this.entry("org_closed", null, m.orgId, { detail: "account_deleted" }));
        for (const d of await this.endEverything(m.orgId, "account_deleted")) touched.add(d);
        continue;
      }
      if (await store.endMember(m.id, clock.now(), "account_deleted")) {
        await this.append(false, this.entry("member_ended", null, m.orgId, { memberId: m.id, role: m.role }));
        for (const d of await this.devicesOfGroups(m.orgId, m.groupIds)) touched.add(d);
        for (const d of await this.removeEngineFor(m.orgId, m.id)) touched.add(d);
        for (const d of await this.dropAuthorityOf(null, m.orgId, m, true)) touched.add(d);
      }
    }
    await this.syncDevices([...touched]);
  }

  async exportFor(userId: string): Promise<OrgMembershipExport[]> {
    const out: OrgMembershipExport[] = [];
    for (const m of await this.deps.store.listOpenMembershipsForUser(userId)) {
      const org = await this.deps.store.getOrg(m.orgId);
      if (org)
        out.push({ orgId: org.id, kind: org.kind, name: org.name, role: m.role, createdAt: m.createdAt });
    }
    return out;
  }

  // --- internals -----------------------------------------------------------------------------------------

  private requireEnabled(): void {
    if (!this.enabled) throw notFound();
  }

  /** The caller's open membership of an open organization; 404 for everyone else. */
  private async membership(userId: string, rawOrgId: string): Promise<Membership> {
    this.requireEnabled();
    const orgId = parseId(rawOrgId);
    const org = await this.deps.store.getOrg(orgId);
    if (!org || org.closedAt !== null) throw notFound();
    const member = (await this.deps.store.listOpenMembershipsForUser(userId)).find((m) => m.orgId === org.id);
    if (member === undefined) throw notFound();
    return { org, member };
  }

  private async orgOpen(orgId: string): Promise<boolean> {
    const org = await this.deps.store.getOrg(orgId);
    return org !== null && org.closedAt === null;
  }

  private async memberOf(orgId: string, rawMemberId: string): Promise<OrgMemberRecord> {
    const id = parseId(rawMemberId);
    const m = await this.deps.store.getMember(id);
    if (!m || m.orgId !== orgId || m.endedAt !== null) throw notFound();
    return m;
  }

  private async group(orgId: string, groupId: string): Promise<OrgGroupRecord> {
    const g = (await this.deps.store.listGroups(orgId)).find((x) => x.id === groupId);
    if (g === undefined) throw badRequest("unknown_group");
    return g;
  }

  private async ownedDevice(userId: string, rawId: string): Promise<DeviceRecord> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device || device.binding === null || device.binding.userId !== userId) throw notFound();
    return device;
  }

  /** The organization's open link to the car (current ownership period); 404 otherwise. */
  private async linkOf(
    orgId: string,
    rawDeviceId: string,
  ): Promise<{ link: OrgDeviceLinkRecord; device: DeviceRecord }> {
    this.requireEnabled();
    const parsed = deviceIdSchema.safeParse(rawDeviceId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device) throw notFound();
    const link = (await this.deps.store.listOpenLinksForDevice(device.id)).find(
      (l) => l.orgId === orgId && this.isOpenLink(l, device),
    );
    if (link === undefined || !(await this.orgOpen(orgId))) throw notFound();
    return { link, device };
  }

  private async fleetLink(device: DeviceRecord): Promise<OrgDeviceLinkRecord | null> {
    if (device.binding === null) return null;
    const links = await this.deps.store.listOpenLinksForDevice(device.id);
    return links.find((l) => l.kind === "fleet" && this.isOpenLink(l, device)) ?? null;
  }

  private isOpenLink(l: OrgDeviceLinkRecord, device: DeviceRecord): boolean {
    const now = this.deps.clock.now();
    return (
      l.endedAt === null &&
      (l.expiresAt === null || l.expiresAt > now) &&
      device.binding !== null &&
      device.binding.id === l.bindingId
    );
  }

  /** The member sees the car: owners and admins every car, others the cars of their groups. */
  private sees(member: OrgMemberRecord, link: OrgDeviceLinkRecord): boolean {
    if (ORG_SEES_ALL.has(member.role) || link.kind === "service") return true;
    return link.groupId !== null && member.groupIds.includes(link.groupId);
  }

  /**
   * The member's key on a fleet car: their role sends commands and the car is in one of their groups. Owners
   * and admins too only for the groups they put themselves in (an admin does not hold a key on every car).
   */
  private keyFor(
    member: OrgMemberRecord,
    link: OrgDeviceLinkRecord,
  ): {
    keySubject: string;
    keyClass: OrgKeyClass;
    kidRole: KidRole;
    engineAllowed: boolean;
  } | null {
    if (link.kind !== "fleet" || link.groupId === null || !member.groupIds.includes(link.groupId))
      return null;
    const engineAllowed = this.deps.policy.engineForMembers && link.engineMemberIds.includes(member.id);
    const kidRole = kidRoleForOrg(member.role, engineAllowed);
    if (kidRole === null) return null;
    const keyClass: OrgKeyClass = kidRole === "owner" ? "engine" : "base";
    return {
      keySubject: orgKeySubject(link.id, keyClass),
      keyClass,
      kidRole,
      engineAllowed: engineAllowed && kidRole === "owner",
    };
  }

  /**
   * May `me` hand out `role` for these groups (no one gives more than they hold)? A fleet manager names at
   * least one group, all theirs: someone in no group belongs to the owner and admins only (decided by the
   * owner on 2026-12-22), so a manager cannot create or leave behind a person they could not manage.
   */
  private mayHandOut(me: OrgMemberRecord, role: OrgRole, groupIds: readonly string[]): boolean {
    if (!ORG_ASSIGNABLE[me.role].includes(role)) return false;
    if (ORG_SEES_ALL.has(me.role)) return true;
    return groupIds.length > 0 && groupIds.every((g) => me.groupIds.includes(g));
  }

  /** Does `me` manage `target` (change or remove them; `listing`: may see them in the member list)? */
  private manages(me: OrgMemberRecord, target: OrgMemberRecord, listing: boolean): boolean {
    if (listing && target.id === me.id) return true;
    if (me.role === "owner") return true;
    if (!ORG_ASSIGNABLE[me.role].includes(target.role)) return false;
    if (ORG_SEES_ALL.has(me.role)) return true;
    // A fleet manager: drivers and viewers in at least one group, all of them theirs. Drivers and viewers
    // in no group are for the owner and admins only (decided by the owner on 2026-12-22).
    return target.groupIds.length > 0 && target.groupIds.every((g) => me.groupIds.includes(g));
  }

  /** Checks a role and groups `me` wants to give: the role fits the organization, groups exist and are theirs. */
  private async checkAssignment(
    org: OrgRecord,
    me: OrgMemberRecord,
    role: OrgRole,
    groupIds: readonly string[],
  ): Promise<string[]> {
    if (!ORG_KIND_ROLES[org.kind].includes(role)) throw badRequest("role_not_in_org_kind");
    const unique = [...new Set(groupIds)];
    if (unique.length > 0 && org.kind !== "fleet") throw badRequest("not_a_fleet");
    const live = new Set((await this.deps.store.listGroups(org.id)).map((g) => g.id));
    if (unique.some((g) => !live.has(g))) throw badRequest("unknown_group");
    if (!this.mayHandOut(me, role, unique)) throw forbidden();
    return unique;
  }

  /** Fleet cars of the organization in any of these groups (kid tables to resync). */
  private async devicesOfGroups(orgId: string, groupIds: readonly string[]): Promise<string[]> {
    if (groupIds.length === 0) return [];
    return (await this.deps.store.listDeviceLinks(orgId))
      .filter(
        (l) => l.endedAt === null && l.kind === "fleet" && l.groupId !== null && groupIds.includes(l.groupId),
      )
      .map((l) => l.deviceId);
  }

  /**
   * A member left or changed role: the car owners' engine switches for them go too (a new membership or role
   * starts without). Returns the cars whose switches changed (kid tables to resync).
   */
  private async removeEngineFor(orgId: string, memberId: string): Promise<string[]> {
    const touched: string[] = [];
    for (const l of await this.deps.store.listDeviceLinks(orgId)) {
      if (l.endedAt === null && l.engineMemberIds.includes(memberId)) {
        await this.deps.store.updateDeviceLink(
          l.id,
          l.groupId,
          l.engineMemberIds.filter((m) => m !== memberId),
        );
        await this.append(
          false,
          this.entry("engine_changed", null, orgId, {
            memberId,
            deviceId: l.deviceId,
            bindingId: l.bindingId,
            detail: "engine=off;reason=member_changed",
          }),
        );
        touched.push(l.deviceId);
      }
    }
    return touched;
  }

  /** After a member's role or groups changed or they left: what they handed out or brought in follows. */
  private async afterAuthorityChange(
    auth: AuthContext,
    orgId: string,
    member: OrgMemberRecord,
    ended: boolean,
    touched: string[],
  ): Promise<void> {
    touched.push(...(await this.dropAuthorityOf(auth, orgId, member, ended)));
    await this.syncDevices(touched);
  }

  /**
   * A member left (`ended`) or now holds `member`'s role and groups:
   * - their open invites that they could no longer hand out are cancelled (accept checks this again);
   * - cars they own leave the fleet once they are no longer its owner or admin: the car owner must be able to
   *   see and manage who works with their car (fail-safe: the link ends rather than staying unmanaged).
   * Returns the cars whose fleet link ended.
   */
  private async dropAuthorityOf(
    auth: AuthContext | null,
    orgId: string,
    member: OrgMemberRecord,
    ended: boolean,
  ): Promise<string[]> {
    const { store, clock } = this.deps;
    const now = clock.now();
    for (const i of await store.listMemberInvites(orgId)) {
      if (i.createdBy !== member.userId || !isOpenInvite(i, now)) continue;
      if (!ended && this.mayHandOut(member, i.role, i.groupIds)) continue;
      if (await store.cancelMemberInvite(i.id, now)) {
        await this.append(
          false,
          this.entry("member_invite_cancelled", auth, orgId, {
            role: i.role,
            detail: `invite=${i.id};reason=creator_changed`,
          }),
        );
      }
    }
    if (!ended && ORG_SEES_ALL.has(member.role)) return [];
    const touched: string[] = [];
    for (const l of await store.listDeviceLinks(orgId)) {
      if (l.endedAt !== null || l.kind !== "fleet" || l.ownerUserId !== member.userId) continue;
      if (await store.endDeviceLink(l.id, now, "removed")) {
        await this.append(
          false,
          this.entry("device_ended", auth, orgId, {
            deviceId: l.deviceId,
            bindingId: l.bindingId,
            detail: "reason=owner_not_admin",
          }),
        );
        touched.push(l.deviceId);
      }
    }
    return touched;
  }

  /** Ends every membership and car link of a closed organization; returns the fleet cars to resync. */
  private async endEverything(orgId: string, reason: "org_closed" | "account_deleted"): Promise<string[]> {
    const { store, clock } = this.deps;
    const linkReason: DeviceLinkEndReason = reason;
    const touched: string[] = [];
    for (const l of await store.listDeviceLinks(orgId)) {
      if (l.endedAt === null && (await store.endDeviceLink(l.id, clock.now(), linkReason))) {
        if (l.kind === "fleet") touched.push(l.deviceId);
      }
    }
    for (const m of await store.listMembers(orgId)) {
      if (m.endedAt === null) await store.endMember(m.id, clock.now(), "org_closed");
    }
    for (const i of await store.listMemberInvites(orgId)) {
      if (i.acceptedAt === null && i.cancelledAt === null) await store.cancelMemberInvite(i.id, clock.now());
    }
    return touched;
  }

  private async syncDevices(deviceIds: readonly string[]): Promise<void> {
    for (const id of new Set(deviceIds)) await this.deps.kidSync?.deviceChanged(id, "share");
  }

  private async detail({ org, member }: Membership): Promise<OrgDetailView> {
    const { store } = this.deps;
    const groups = await store.listGroups(org.id);
    const members = (await store.listMembers(org.id)).filter((m) => m.endedAt === null);
    const links = (await store.listDeviceLinks(org.id)).filter((l) => l.endedAt === null);
    return {
      ...summary(org, member),
      groups: groups.map((g) => ({ groupId: g.id, name: g.name })),
      groupIds: member.groupIds,
      memberCount: members.length,
      deviceCount: links.length,
    };
  }

  /**
   * One car for one member (or, `carOwnerId`, for the car's owner managing engine switches). Fields follow
   * the member's permissions; a workshop never sees the position.
   */
  private async deviceView(
    org: OrgRecord,
    member: OrgMemberRecord | null,
    link: OrgDeviceLinkRecord,
    device: DeviceRecord,
    carOwnerId?: string,
  ): Promise<OrgDeviceView> {
    const binding = device.binding;
    const role = member === null ? null : orgMatrixRole(member.role);
    const may = (p: Permission) => role !== null && roleAllows(role, p);
    let commands: CommandCode[] = [];
    let keySlot = true;
    if (member !== null) {
      const key = this.keyFor(member, link);
      if (key !== null) {
        const keys = await this.deps.slots.activeShareKeys(device);
        keySlot = keys.some((k) => k.keySubject === key.keySubject);
        if (keySlot) {
          commands = COMMANDS.filter((c) => {
            const p = COMMAND_PERMISSION[c];
            return may(p) && (p !== "remote.engine" || key.engineAllowed);
          });
        }
      }
    }
    let vehicle: OrgDeviceView["vehicle"] = null;
    if (binding !== null) {
      const v = await this.deps.records.get(binding.userId, "vehicle", binding.vehicleId);
      if (v?.data && !v.deleted) vehicle = { make: v.data.make, model: v.data.model, year: v.data.year };
    }
    const point =
      binding === null ? null : ((await this.deps.telemetry?.latest(device.id, binding.id)) ?? null);
    let latest: OrgTelemetryView | null = null;
    if (point !== null) {
      latest = { ts: point.ts, speedKmh: point.speedKmh, motion: point.motion };
      if (may("live_data.read")) {
        latest.ignition = point.ignition;
        latest.batteryMv = point.batteryMv;
        latest.coolantC = point.coolantC;
      }
      if (may("diagnostics.read")) latest.dtcs = point.dtcs;
      // Live position in list views only for a driver (their assigned cars: they see no others); everyone else
      // reads it through an audited LOCATE (owner's decision, SECURITY-REVIEW area 4).
      if (
        link.kind === "fleet" &&
        member?.role === "driver" &&
        may("location.read") &&
        binding?.locationConsent === true
      ) {
        latest.latE7 = point.latE7;
        latest.lonE7 = point.lonE7;
      }
    }
    const showEngine =
      carOwnerId !== undefined || (member !== null && ORG_SEES_ALL.has(member.role) && link.kind === "fleet");
    return {
      linkId: link.id,
      kind: link.kind,
      deviceId: device.id,
      groupId: link.groupId,
      vehicle,
      status: device.status,
      locationConsent: binding?.locationConsent === true,
      lastSeenAt: device.lastSeenAt,
      expiresAt: link.expiresAt,
      commands,
      keySlot,
      ...(showEngine ? { engineMemberIds: [...link.engineMemberIds] } : {}),
      latest,
    };
  }

  private entry(
    event: OrgAuditEvent,
    auth: AuthContext | null,
    orgId: string | null,
    rest: Partial<Pick<OrgAuditEntry, "memberId" | "deviceId" | "bindingId" | "role" | "detail">>,
  ): OrgAuditEntry {
    return {
      id: randomUuid(),
      at: this.deps.clock.now(),
      event,
      actorUserId: auth?.userId ?? null,
      sessionId: auth?.sessionId ?? null,
      orgId,
      memberId: rest.memberId ?? null,
      deviceId: rest.deviceId ?? null,
      bindingId: rest.bindingId ?? null,
      role: rest.role ?? null,
      detail: rest.detail ?? null,
    };
  }

  /** `required`: a failed write stops the request (nothing changed yet); otherwise it is logged. */
  private async append(required: boolean, entry: OrgAuditEntry): Promise<void> {
    try {
      await this.deps.audit.append(entry);
    } catch (err) {
      this.deps.logger.error("organization audit write failed", {
        event: entry.event,
        error: err instanceof Error ? err.name : typeof err,
      });
      if (required) throw new ApiError(500, "audit_failed");
    }
  }
}

const forbidden = () => new ApiError(403, "role_not_allowed");

function parseId(raw: string): string {
  const id = uuidSchema.safeParse(raw);
  if (!id.success) throw badRequest("invalid_id");
  return id.data;
}

const isOpenInvite = (i: OrgMemberInviteRecord, now: number) =>
  i.acceptedAt === null && i.cancelledAt === null && i.expiresAt > now;

function summary(org: OrgRecord, m: OrgMemberRecord): OrgSummaryView {
  return {
    orgId: org.id,
    kind: org.kind,
    name: org.name,
    memberId: m.id,
    role: m.role,
    createdAt: org.createdAt,
  };
}

function memberView(m: OrgMemberRecord, userId: string): MemberView {
  return {
    memberId: m.id,
    role: m.role,
    groupIds: [...m.groupIds],
    label: m.label,
    createdAt: m.createdAt,
    you: m.userId === userId,
  };
}

function inviteView(i: OrgMemberInviteRecord): OrgInviteView {
  return {
    inviteId: i.id,
    role: i.role,
    groupIds: [...i.groupIds],
    label: i.label,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
  };
}
