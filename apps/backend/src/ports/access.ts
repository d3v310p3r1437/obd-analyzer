import type { ShareRole } from "../access/roles.js";

/**
 * Ports for sharing a device (docs/specs/access-control.md): one person's share of one car (grant), the
 * single-use invite that creates it, and the append-only audit of both. In-memory adapters in
 * src/adapters/memory-access.ts, PostgreSQL in src/adapters/postgres/access.ts (migration 006_access).
 *
 * A share belongs to one ownership period (`bindingId`): when the owner unbinds or the car changes hands,
 * every share of the old period stops counting at once, whatever its rows still say.
 */

export type GrantEndReason = "revoked" | "left" | "expired" | "owner_changed" | "account_deleted";

export interface AccessGrantRecord {
  id: string;
  deviceId: string;
  bindingId: string;
  /** The owner who shared (the binding's user when the share was made). */
  ownerUserId: string;
  granteeUserId: string;
  role: ShareRole;
  /** Remote engine start/stop for this person on this car (drivers only, owner's choice). */
  engineAllowed: boolean;
  /** Owner's own name for the person, e.g. "Bat"; shown only to the owner. */
  label: string | null;
  createdAt: number;
  /** The share ends by itself here (epoch ms); null = until revoked. Guests always have one. */
  expiresAt: number | null;
  endedAt: number | null;
  endReason: GrantEndReason | null;
  inviteId: string;
  /** The person may see the car's position (LOCATE, location fields); the owner's switch per share. */
  locationAllowed: boolean;
  /**
   * When the owner approved who joined (engine-enabled invites need it); null = waiting for the owner: the
   * share holds a slot but no key and no command until then. Shares without engine are approved at accept.
   */
  approvedAt: number | null;
}

export interface AccessInviteRecord {
  id: string;
  deviceId: string;
  bindingId: string;
  ownerUserId: string;
  /** HMAC(share key, "access-invite", token). The token itself is never stored. */
  tokenHash: string;
  role: ShareRole;
  engineAllowed: boolean;
  label: string | null;
  /** Length of the share from acceptance (ms); null = until revoked. */
  grantTtlMs: number | null;
  /** The share it makes may see the car's position. */
  locationAllowed: boolean;
  createdAt: number;
  /** The invite can be accepted until then. */
  expiresAt: number;
  acceptedAt: number | null;
  acceptedBy: string | null;
  cancelledAt: number | null;
}

export type AccessAuditEvent =
  | "invite_created"
  | "invite_cancelled"
  | "invite_accepted"
  | "grant_revoked"
  | "grant_left"
  | "grant_expired"
  | "grant_ended"
  | "grant_approved"
  | "grant_location_changed";

export interface AccessAuditEntry {
  id: string;
  at: number;
  event: AccessAuditEvent;
  /** Who did it; null for the server's own jobs (expiry). */
  actorUserId: string | null;
  sessionId: string | null;
  deviceId: string;
  bindingId: string;
  inviteId: string | null;
  grantId: string | null;
  granteeUserId: string | null;
  role: ShareRole;
  engineAllowed: boolean;
  expiresAt: number | null;
  reason: string | null;
}

export interface AccessStore {
  /**
   * Stores an invite. With `maxOpen`, only while the ownership period holds fewer than `maxOpen` open shares
   * and open invites at `invite.createdAt` (counted and stored as one step, so two owners' phones racing
   * cannot both take the last slot): false, nothing stored, when it is full.
   */
  putInvite(invite: AccessInviteRecord, maxOpen?: number): Promise<boolean>;
  getInvite(id: string): Promise<AccessInviteRecord | null>;
  getInviteByTokenHash(tokenHash: string): Promise<AccessInviteRecord | null>;
  /** Invites of one ownership period, newest first. */
  listInvites(deviceId: string, bindingId: string): Promise<AccessInviteRecord[]>;
  /**
   * Accepts an open invite and stores its grant in one step: false (nothing stored) when the invite was
   * already accepted, cancelled or past its end at `grant.createdAt`, when the grantee already has an open
   * grant for this binding, or (`maxOpen`) when the binding already holds `maxOpen` open grants. The count
   * and the insert are one step (two invitees racing cannot both take the last slot).
   */
  accept(inviteId: string, grant: AccessGrantRecord, maxOpen?: number): Promise<boolean>;
  /** Cancels an open invite; false when it was accepted or cancelled already. */
  cancelInvite(id: string, at: number): Promise<boolean>;
  getGrant(id: string): Promise<AccessGrantRecord | null>;
  /** Grants of one ownership period (open and ended), newest first. */
  listGrants(deviceId: string, bindingId: string): Promise<AccessGrantRecord[]>;
  /** Open grants of the user (any device), newest first. */
  listOpenGrantsForGrantee(userId: string): Promise<AccessGrantRecord[]>;
  /** Ends an open grant; false when it had ended already. */
  endGrant(id: string, at: number, reason: GrantEndReason): Promise<boolean>;
  /** Approves an open grant that waits for the owner; false when it was approved or ended already. */
  approveGrant(id: string, at: number): Promise<boolean>;
  /** Sets an open grant's "may see the position" switch; false when it has ended. */
  setLocationAllowed(id: string, allowed: boolean): Promise<boolean>;
  /** Open grants with `expiresAt <= now`, oldest first, at most `limit`. */
  listExpired(now: number, limit: number): Promise<AccessGrantRecord[]>;
}

export interface AccessAuditStore {
  append(entry: AccessAuditEntry): Promise<void>;
  /** Entries of one device, newest first (the owner's view; tests). */
  listForDevice(deviceId: string, limit: number): Promise<AccessAuditEntry[]>;
}
