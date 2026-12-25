import type { OrgKind, OrgRole } from "../access/roles.js";

/**
 * Ports for organizations (docs/specs/access-control.md §6): fleets and workshops, their members, groups of
 * cars, the cars they hold and the append-only audit of every change. In-memory adapters in
 * src/adapters/memory-orgs.ts, PostgreSQL in src/adapters/postgres/orgs.ts (migration 007_organizations).
 *
 * A car link belongs to one ownership period (`bindingId`) like a share: when the car's owner unbinds it or
 * the car changes hands, the link stops counting at once, whatever its row still says.
 */

export interface OrgRecord {
  id: string;
  kind: OrgKind;
  name: string;
  /** Null once that account is deleted. */
  createdBy: string | null;
  createdAt: number;
  closedAt: number | null;
}

export type MemberEndReason = "removed" | "left" | "org_closed" | "account_deleted";

export interface OrgMemberRecord {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  /** The groups whose cars this member works with. Owners and admins see every car anyway. */
  groupIds: string[];
  /** The inviter's own name for the person; shown to those who manage members. */
  label: string | null;
  createdAt: number;
  endedAt: number | null;
  endReason: MemberEndReason | null;
  /** The invite that made the membership; null for the organization's creator. */
  inviteId: string | null;
}

export interface OrgMemberInviteRecord {
  id: string;
  orgId: string;
  /** Null once that account is deleted. */
  createdBy: string | null;
  /** HMAC(share key, "org-invite", token). The token itself is never stored. */
  tokenHash: string;
  role: OrgRole;
  groupIds: string[];
  label: string | null;
  createdAt: number;
  expiresAt: number;
  acceptedAt: number | null;
  acceptedBy: string | null;
  cancelledAt: number | null;
}

export interface OrgGroupRecord {
  id: string;
  orgId: string;
  name: string;
  createdAt: number;
  deletedAt: number | null;
}

/**
 * `fleet`: the car's owner put their car in the organization (one fleet at a time per ownership period).
 * `service`: the car's owner gave a workshop a time-limited, read-only look at it (no key, no position).
 */
export type DeviceLinkKind = "fleet" | "service";
export type DeviceLinkEndReason = "removed" | "expired" | "org_closed" | "account_deleted";

export interface OrgDeviceLinkRecord {
  id: string;
  orgId: string;
  kind: DeviceLinkKind;
  deviceId: string;
  bindingId: string;
  /** The car's owner when the link was made (the binding's user). */
  ownerUserId: string;
  /** Fleet links: the group the car is in (null = none yet: only owners and admins see it). */
  groupId: string | null;
  /** Fleet links: members the car's owner allowed remote engine start/stop on this car. */
  engineMemberIds: string[];
  /** Null once that account is deleted. */
  createdBy: string | null;
  createdAt: number;
  /** Service links always end; fleet links run until removed. */
  expiresAt: number | null;
  endedAt: number | null;
  endReason: DeviceLinkEndReason | null;
}

/** A car owner's single-use code that gives one workshop a service link when redeemed. */
export interface ServiceTokenRecord {
  id: string;
  deviceId: string;
  bindingId: string;
  ownerUserId: string;
  /** HMAC(share key, "service-token", token). */
  tokenHash: string;
  /** Length of the service link from redemption (ms). */
  linkTtlMs: number;
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
  redeemedByOrg: string | null;
  cancelledAt: number | null;
}

export interface OrgStore {
  /** Stores the organization and its first member (the creator as owner) together. */
  createOrg(org: OrgRecord, owner: OrgMemberRecord): Promise<void>;
  getOrg(id: string): Promise<OrgRecord | null>;
  /** Closes an open organization; false when it was closed already. */
  closeOrg(id: string, at: number): Promise<boolean>;

  getMember(id: string): Promise<OrgMemberRecord | null>;
  /** Members of one organization (open and ended), oldest first. */
  listMembers(orgId: string): Promise<OrgMemberRecord[]>;
  /** Open memberships of the user (any organization), oldest first. */
  listOpenMembershipsForUser(userId: string): Promise<OrgMemberRecord[]>;
  /** Changes an open member's role and groups; false when the membership has ended. */
  updateMember(id: string, role: OrgRole, groupIds: string[]): Promise<boolean>;
  /** Ends an open membership; false when it had ended already. */
  endMember(id: string, at: number, reason: MemberEndReason): Promise<boolean>;

  putMemberInvite(invite: OrgMemberInviteRecord): Promise<void>;
  getMemberInvite(id: string): Promise<OrgMemberInviteRecord | null>;
  getMemberInviteByTokenHash(tokenHash: string): Promise<OrgMemberInviteRecord | null>;
  /** Invites of one organization, newest first. */
  listMemberInvites(orgId: string): Promise<OrgMemberInviteRecord[]>;
  cancelMemberInvite(id: string, at: number): Promise<boolean>;
  /**
   * Accepts an open invite and stores the membership in one step: false (nothing stored) when the invite was
   * accepted or cancelled already or is past its end at `member.createdAt`, the person already has an open
   * membership of this organization, or (`maxMembers`) the organization already has that many open members
   * (counted and stored as one step).
   */
  acceptMemberInvite(inviteId: string, member: OrgMemberRecord, maxMembers?: number): Promise<boolean>;

  putGroup(group: OrgGroupRecord): Promise<void>;
  /** Groups of one organization that are not deleted, oldest first. */
  listGroups(orgId: string): Promise<OrgGroupRecord[]>;
  deleteGroup(id: string, at: number): Promise<boolean>;

  /**
   * Stores a car link; false (nothing stored) when the car already has an open fleet link of this ownership
   * period (fleet), or an open link to the same organization (either kind).
   */
  addDeviceLink(link: OrgDeviceLinkRecord): Promise<boolean>;
  getDeviceLink(id: string): Promise<OrgDeviceLinkRecord | null>;
  /** Links of one organization (open and ended), oldest first. */
  listDeviceLinks(orgId: string): Promise<OrgDeviceLinkRecord[]>;
  /** Open links of one car (any organization, any ownership period), oldest first. */
  listOpenLinksForDevice(deviceId: string): Promise<OrgDeviceLinkRecord[]>;
  /** Changes an open fleet link's group and engine list; false when the link has ended. */
  updateDeviceLink(id: string, groupId: string | null, engineMemberIds: string[]): Promise<boolean>;
  endDeviceLink(id: string, at: number, reason: DeviceLinkEndReason): Promise<boolean>;
  /** Open links with `expiresAt <= now`, oldest end first, at most `limit`. */
  listExpiredLinks(now: number, limit: number): Promise<OrgDeviceLinkRecord[]>;

  putServiceToken(token: ServiceTokenRecord): Promise<void>;
  getServiceTokenByHash(tokenHash: string): Promise<ServiceTokenRecord | null>;
  /** Tokens of one car and ownership period, newest first. */
  listServiceTokens(deviceId: string, bindingId: string): Promise<ServiceTokenRecord[]>;
  cancelServiceToken(id: string, at: number): Promise<boolean>;
  /**
   * Marks an open token redeemed and stores its service link in one step: false (nothing stored) when the
   * token was used or cancelled already or is past its end at `link.createdAt`, or the organization already
   * has an open link to the car.
   */
  redeemServiceToken(tokenId: string, link: OrgDeviceLinkRecord): Promise<boolean>;
}

export const ORG_AUDIT_EVENTS = [
  "org_created",
  "org_closed",
  "member_invited",
  "member_invite_cancelled",
  "member_joined",
  "member_updated",
  "member_removed",
  "member_left",
  "member_ended",
  "group_created",
  "group_deleted",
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
  "ownership_transferred",
] as const;
export type OrgAuditEvent = (typeof ORG_AUDIT_EVENTS)[number];

export interface OrgAuditEntry {
  id: string;
  at: number;
  event: OrgAuditEvent;
  /** Who did it; null for the server's own jobs (expiry, account deletion). */
  actorUserId: string | null;
  sessionId: string | null;
  /** Null only for a service token that no workshop has redeemed yet. */
  orgId: string | null;
  /** The membership the change is about (invited, joined, removed, engine switch). */
  memberId: string | null;
  deviceId: string | null;
  bindingId: string | null;
  role: OrgRole | null;
  /** Short machine-readable detail, e.g. `engine=on`, `group=<id>`, `expires=<ms>`. Never a token. */
  detail: string | null;
}

export interface OrgAuditStore {
  append(entry: OrgAuditEntry): Promise<void>;
  /** Entries of one organization, newest first. */
  listForOrg(orgId: string, limit: number): Promise<OrgAuditEntry[]>;
  /** Entries about one car, newest first (the car owner's view). */
  listForDevice(deviceId: string, limit: number): Promise<OrgAuditEntry[]>;
}
