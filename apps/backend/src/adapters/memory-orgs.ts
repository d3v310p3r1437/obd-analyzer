import type { OrgRole } from "../access/roles.js";
import type {
  DeviceLinkEndReason,
  MemberEndReason,
  OrgAuditEntry,
  OrgAuditStore,
  OrgDeviceLinkRecord,
  OrgGroupRecord,
  OrgMemberInviteRecord,
  OrgMemberRecord,
  OrgRecord,
  OrgStore,
  ServiceTokenRecord,
} from "../ports/orgs.js";

type Created = { createdAt: number; id: string };
const oldestFirst = <T extends Created>(a: T, b: T) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
const newestFirst = <T extends Created>(a: T, b: T) => oldestFirst(b, a);

/** Copies with fresh arrays, like a database would return. */
const copyMember = (m: OrgMemberRecord): OrgMemberRecord => ({ ...m, groupIds: [...m.groupIds] });
const copyInvite = (i: OrgMemberInviteRecord): OrgMemberInviteRecord => ({ ...i, groupIds: [...i.groupIds] });
const copyLink = (l: OrgDeviceLinkRecord): OrgDeviceLinkRecord => ({
  ...l,
  engineMemberIds: [...l.engineMemberIds],
});

/** In-memory organization store (development and tests only). */
export class MemoryOrgStore implements OrgStore {
  private readonly orgs = new Map<string, OrgRecord>();
  private readonly members = new Map<string, OrgMemberRecord>();
  private readonly invites = new Map<string, OrgMemberInviteRecord>();
  private readonly groups = new Map<string, OrgGroupRecord>();
  private readonly links = new Map<string, OrgDeviceLinkRecord>();
  private readonly tokens = new Map<string, ServiceTokenRecord>();

  async createOrg(org: OrgRecord, owner: OrgMemberRecord): Promise<void> {
    this.orgs.set(org.id, { ...org });
    this.members.set(owner.id, copyMember(owner));
  }

  async getOrg(id: string): Promise<OrgRecord | null> {
    const o = this.orgs.get(id);
    return o ? { ...o } : null;
  }

  async closeOrg(id: string, at: number): Promise<boolean> {
    const o = this.orgs.get(id);
    if (!o || o.closedAt !== null) return false;
    this.orgs.set(id, { ...o, closedAt: at });
    return true;
  }

  async getMember(id: string): Promise<OrgMemberRecord | null> {
    const m = this.members.get(id);
    return m ? copyMember(m) : null;
  }

  async listMembers(orgId: string): Promise<OrgMemberRecord[]> {
    return [...this.members.values()]
      .filter((m) => m.orgId === orgId)
      .sort(oldestFirst)
      .map(copyMember);
  }

  async listOpenMembershipsForUser(userId: string): Promise<OrgMemberRecord[]> {
    return [...this.members.values()]
      .filter((m) => m.userId === userId && m.endedAt === null)
      .sort(oldestFirst)
      .map(copyMember);
  }

  async updateMember(id: string, role: OrgRole, groupIds: string[]): Promise<boolean> {
    const m = this.members.get(id);
    if (!m || m.endedAt !== null) return false;
    this.members.set(id, { ...m, role, groupIds: [...groupIds] });
    return true;
  }

  async endMember(id: string, at: number, reason: MemberEndReason): Promise<boolean> {
    const m = this.members.get(id);
    if (!m || m.endedAt !== null) return false;
    this.members.set(id, { ...m, endedAt: at, endReason: reason });
    return true;
  }

  async putMemberInvite(invite: OrgMemberInviteRecord): Promise<void> {
    this.invites.set(invite.id, copyInvite(invite));
  }

  async getMemberInvite(id: string): Promise<OrgMemberInviteRecord | null> {
    const i = this.invites.get(id);
    return i ? copyInvite(i) : null;
  }

  async getMemberInviteByTokenHash(tokenHash: string): Promise<OrgMemberInviteRecord | null> {
    for (const i of this.invites.values()) if (i.tokenHash === tokenHash) return copyInvite(i);
    return null;
  }

  async listMemberInvites(orgId: string): Promise<OrgMemberInviteRecord[]> {
    return [...this.invites.values()]
      .filter((i) => i.orgId === orgId)
      .sort(newestFirst)
      .map(copyInvite);
  }

  async cancelMemberInvite(id: string, at: number): Promise<boolean> {
    const i = this.invites.get(id);
    if (!i || i.acceptedAt !== null || i.cancelledAt !== null) return false;
    this.invites.set(id, { ...i, cancelledAt: at });
    return true;
  }

  async acceptMemberInvite(inviteId: string, member: OrgMemberRecord, maxMembers?: number): Promise<boolean> {
    const i = this.invites.get(inviteId);
    if (!i || i.acceptedAt !== null || i.cancelledAt !== null || i.expiresAt <= member.createdAt)
      return false;
    let open = 0;
    for (const m of this.members.values()) {
      if (m.orgId !== member.orgId || m.endedAt !== null) continue;
      if (m.userId === member.userId) return false;
      open += 1;
    }
    if (maxMembers !== undefined && open >= maxMembers) return false;
    this.invites.set(inviteId, { ...i, acceptedAt: member.createdAt, acceptedBy: member.userId });
    this.members.set(member.id, copyMember(member));
    return true;
  }

  async putGroup(group: OrgGroupRecord): Promise<void> {
    this.groups.set(group.id, { ...group });
  }

  async listGroups(orgId: string): Promise<OrgGroupRecord[]> {
    return [...this.groups.values()]
      .filter((g) => g.orgId === orgId && g.deletedAt === null)
      .sort(oldestFirst)
      .map((g) => ({ ...g }));
  }

  async deleteGroup(id: string, at: number): Promise<boolean> {
    const g = this.groups.get(id);
    if (!g || g.deletedAt !== null) return false;
    this.groups.set(id, { ...g, deletedAt: at });
    return true;
  }

  async addDeviceLink(link: OrgDeviceLinkRecord): Promise<boolean> {
    for (const l of this.links.values()) {
      if (l.endedAt !== null || l.deviceId !== link.deviceId) continue;
      if (l.orgId === link.orgId) return false;
      if (link.kind === "fleet" && l.kind === "fleet" && l.bindingId === link.bindingId) return false;
    }
    this.links.set(link.id, copyLink(link));
    return true;
  }

  async getDeviceLink(id: string): Promise<OrgDeviceLinkRecord | null> {
    const l = this.links.get(id);
    return l ? copyLink(l) : null;
  }

  async listDeviceLinks(orgId: string): Promise<OrgDeviceLinkRecord[]> {
    return [...this.links.values()]
      .filter((l) => l.orgId === orgId)
      .sort(oldestFirst)
      .map(copyLink);
  }

  async listOpenLinksForDevice(deviceId: string): Promise<OrgDeviceLinkRecord[]> {
    return [...this.links.values()]
      .filter((l) => l.deviceId === deviceId && l.endedAt === null)
      .sort(oldestFirst)
      .map(copyLink);
  }

  async updateDeviceLink(id: string, groupId: string | null, engineMemberIds: string[]): Promise<boolean> {
    const l = this.links.get(id);
    if (!l || l.endedAt !== null) return false;
    this.links.set(id, { ...l, groupId, engineMemberIds: [...engineMemberIds] });
    return true;
  }

  async endDeviceLink(id: string, at: number, reason: DeviceLinkEndReason): Promise<boolean> {
    const l = this.links.get(id);
    if (!l || l.endedAt !== null) return false;
    this.links.set(id, { ...l, endedAt: at, endReason: reason });
    return true;
  }

  async listExpiredLinks(now: number, limit: number): Promise<OrgDeviceLinkRecord[]> {
    return [...this.links.values()]
      .filter((l) => l.endedAt === null && l.expiresAt !== null && l.expiresAt <= now)
      .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0) || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(copyLink);
  }

  async putServiceToken(token: ServiceTokenRecord): Promise<void> {
    this.tokens.set(token.id, { ...token });
  }

  async getServiceTokenByHash(tokenHash: string): Promise<ServiceTokenRecord | null> {
    for (const t of this.tokens.values()) if (t.tokenHash === tokenHash) return { ...t };
    return null;
  }

  async listServiceTokens(deviceId: string, bindingId: string): Promise<ServiceTokenRecord[]> {
    return [...this.tokens.values()]
      .filter((t) => t.deviceId === deviceId && t.bindingId === bindingId)
      .sort(newestFirst)
      .map((t) => ({ ...t }));
  }

  async cancelServiceToken(id: string, at: number): Promise<boolean> {
    const t = this.tokens.get(id);
    if (!t || t.redeemedAt !== null || t.cancelledAt !== null) return false;
    this.tokens.set(id, { ...t, cancelledAt: at });
    return true;
  }

  async redeemServiceToken(tokenId: string, link: OrgDeviceLinkRecord): Promise<boolean> {
    const t = this.tokens.get(tokenId);
    if (!t || t.redeemedAt !== null || t.cancelledAt !== null || t.expiresAt <= link.createdAt) return false;
    for (const l of this.links.values()) {
      if (l.endedAt === null && l.deviceId === link.deviceId && l.orgId === link.orgId) return false;
    }
    this.tokens.set(tokenId, { ...t, redeemedAt: link.createdAt, redeemedByOrg: link.orgId });
    this.links.set(link.id, copyLink(link));
    return true;
  }
}

export class MemoryOrgAuditStore implements OrgAuditStore {
  readonly entries: OrgAuditEntry[] = [];

  async append(entry: OrgAuditEntry): Promise<void> {
    this.entries.push({ ...entry });
  }

  async listForOrg(orgId: string, limit: number): Promise<OrgAuditEntry[]> {
    return this.newest((e) => e.orgId === orgId, limit);
  }

  async listForDevice(deviceId: string, limit: number): Promise<OrgAuditEntry[]> {
    return this.newest((e) => e.deviceId === deviceId, limit);
  }

  private newest(keep: (e: OrgAuditEntry) => boolean, limit: number): OrgAuditEntry[] {
    // Insertion order breaks ties of equal times, like the database's sequence.
    return this.entries
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => keep(e))
      .sort((a, b) => b.e.at - a.e.at || b.i - a.i)
      .slice(0, limit)
      .map(({ e }) => ({ ...e }));
  }
}
