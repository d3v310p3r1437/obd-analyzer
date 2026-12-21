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
  | "grant_ended";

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
  putInvite(invite: AccessInviteRecord): Promise<void>;
  getInvite(id: string): Promise<AccessInviteRecord | null>;
  getInviteByTokenHash(tokenHash: string): Promise<AccessInviteRecord | null>;
  /** Invites of one ownership period, newest first. */
  listInvites(deviceId: string, bindingId: string): Promise<AccessInviteRecord[]>;
  /**
   * Accepts an open invite and stores its grant in one step: false (nothing stored) when the invite was
   * already accepted or cancelled, or when the grantee already has an open grant for this binding.
   */
  accept(inviteId: string, grant: AccessGrantRecord): Promise<boolean>;
  /** Cancels an open invite; false when it was accepted or cancelled already. */
  cancelInvite(id: string, at: number): Promise<boolean>;
  getGrant(id: string): Promise<AccessGrantRecord | null>;
  /** Grants of one ownership period (open and ended), newest first. */
  listGrants(deviceId: string, bindingId: string): Promise<AccessGrantRecord[]>;
  /** Open grants of the user (any device), newest first. */
  listOpenGrantsForGrantee(userId: string): Promise<AccessGrantRecord[]>;
  /** Ends an open grant; false when it had ended already. */
  endGrant(id: string, at: number, reason: GrantEndReason): Promise<boolean>;
  /** Open grants with `expiresAt <= now`, oldest first, at most `limit`. */
  listExpired(now: number, limit: number): Promise<AccessGrantRecord[]>;
}

export interface AccessAuditStore {
  append(entry: AccessAuditEntry): Promise<void>;
  /** Entries of one device, newest first (the owner's view; tests). */
  listForDevice(deviceId: string, limit: number): Promise<AccessAuditEntry[]>;
}
