import type {
  AccessAuditEntry,
  AccessAuditStore,
  AccessGrantRecord,
  AccessInviteRecord,
  AccessStore,
  GrantEndReason,
} from "../ports/access.js";

const newestFirst = <T extends { createdAt: number; id: string }>(a: T, b: T) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1);

/** In-memory share store (development and tests only). Returns copies, like a database would. */
export class MemoryAccessStore implements AccessStore {
  private readonly invites = new Map<string, AccessInviteRecord>();
  private readonly grants = new Map<string, AccessGrantRecord>();

  async putInvite(invite: AccessInviteRecord, maxOpen?: number): Promise<boolean> {
    if (maxOpen !== undefined) {
      const now = invite.createdAt;
      const grants = [...this.grants.values()].filter(
        (g) =>
          g.deviceId === invite.deviceId &&
          g.bindingId === invite.bindingId &&
          g.endedAt === null &&
          (g.expiresAt === null || g.expiresAt > now),
      ).length;
      const invites = [...this.invites.values()].filter(
        (i) =>
          i.deviceId === invite.deviceId &&
          i.bindingId === invite.bindingId &&
          i.acceptedAt === null &&
          i.cancelledAt === null &&
          i.expiresAt > now,
      ).length;
      if (grants + invites >= maxOpen) return false;
    }
    this.invites.set(invite.id, { ...invite });
    return true;
  }

  async getInvite(id: string): Promise<AccessInviteRecord | null> {
    const i = this.invites.get(id);
    return i ? { ...i } : null;
  }

  async getInviteByTokenHash(tokenHash: string): Promise<AccessInviteRecord | null> {
    for (const i of this.invites.values()) if (i.tokenHash === tokenHash) return { ...i };
    return null;
  }

  async listInvites(deviceId: string, bindingId: string): Promise<AccessInviteRecord[]> {
    return [...this.invites.values()]
      .filter((i) => i.deviceId === deviceId && i.bindingId === bindingId)
      .sort(newestFirst)
      .map((i) => ({ ...i }));
  }

  async accept(inviteId: string, grant: AccessGrantRecord, maxOpen?: number): Promise<boolean> {
    const invite = this.invites.get(inviteId);
    if (!invite || invite.acceptedAt !== null || invite.cancelledAt !== null) return false;
    if (invite.expiresAt <= grant.createdAt) return false;
    let open = 0;
    for (const g of this.grants.values()) {
      if (g.bindingId !== grant.bindingId || g.endedAt !== null) continue;
      if (g.granteeUserId === grant.granteeUserId) return false;
      if (g.expiresAt === null || g.expiresAt > grant.createdAt) open += 1;
    }
    if (maxOpen !== undefined && open >= maxOpen) return false;
    this.invites.set(inviteId, { ...invite, acceptedAt: grant.createdAt, acceptedBy: grant.granteeUserId });
    this.grants.set(grant.id, { ...grant });
    return true;
  }

  async cancelInvite(id: string, at: number): Promise<boolean> {
    const invite = this.invites.get(id);
    if (!invite || invite.acceptedAt !== null || invite.cancelledAt !== null) return false;
    this.invites.set(id, { ...invite, cancelledAt: at });
    return true;
  }

  async getGrant(id: string): Promise<AccessGrantRecord | null> {
    const g = this.grants.get(id);
    return g ? { ...g } : null;
  }

  async listGrants(deviceId: string, bindingId: string): Promise<AccessGrantRecord[]> {
    return [...this.grants.values()]
      .filter((g) => g.deviceId === deviceId && g.bindingId === bindingId)
      .sort(newestFirst)
      .map((g) => ({ ...g }));
  }

  async listOpenGrantsForGrantee(userId: string): Promise<AccessGrantRecord[]> {
    return [...this.grants.values()]
      .filter((g) => g.granteeUserId === userId && g.endedAt === null)
      .sort(newestFirst)
      .map((g) => ({ ...g }));
  }

  async endGrant(id: string, at: number, reason: GrantEndReason): Promise<boolean> {
    const g = this.grants.get(id);
    if (!g || g.endedAt !== null) return false;
    this.grants.set(id, { ...g, endedAt: at, endReason: reason });
    return true;
  }

  async approveGrant(id: string, at: number): Promise<boolean> {
    const g = this.grants.get(id);
    if (!g || g.endedAt !== null || g.approvedAt !== null) return false;
    this.grants.set(id, { ...g, approvedAt: at });
    return true;
  }

  async setLocationAllowed(id: string, allowed: boolean): Promise<boolean> {
    const g = this.grants.get(id);
    if (!g || g.endedAt !== null) return false;
    this.grants.set(id, { ...g, locationAllowed: allowed });
    return true;
  }

  async listExpired(now: number, limit: number): Promise<AccessGrantRecord[]> {
    return [...this.grants.values()]
      .filter((g) => g.endedAt === null && g.expiresAt !== null && g.expiresAt <= now)
      .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0) || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((g) => ({ ...g }));
  }
}

export class MemoryAccessAuditStore implements AccessAuditStore {
  readonly entries: AccessAuditEntry[] = [];

  async append(entry: AccessAuditEntry): Promise<void> {
    this.entries.push({ ...entry });
  }

  async listForDevice(deviceId: string, limit: number): Promise<AccessAuditEntry[]> {
    return this.entries
      .filter((e) => e.deviceId === deviceId)
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
}
