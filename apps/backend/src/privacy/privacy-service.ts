import type { AccessService, GrantView } from "../access/access-service.js";
import type { OrgMembershipExport, OrgService } from "../access/org-service.js";
import type { SessionView } from "../auth/session-service.js";
import type { DeviceService, DeviceView } from "../devices/device-service.js";
import type { Repositories } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { notFound } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { type SyncRecord, toSyncRecord } from "../sync/sync-service.js";

const EXPORT_PAGE = 500;

export interface DataExport {
  format: "obda-export-v1";
  exportedAt: number;
  user: { id: string; phoneMasked: string; createdAt: number };
  sessions: SessionView[];
  /** Every live record (vehicles without the VIN hash, reports, service notes). */
  records: SyncRecord[];
  shareLinks: {
    id: string;
    reportId: string;
    createdAt: number;
    expiresAt: number;
    revokedAt: number | null;
  }[];
  /** Telematics devices bound to the account (telemetry history export is a follow-up, see TASKS P3-06). */
  devices: DeviceView[];
  /** Devices other people shared with this account (docs/specs/access-control.md). */
  sharesReceived: GrantView[];
  /** Fleets and workshops this account is a member of (docs/specs/access-control.md §6). */
  organizations: OrgMembershipExport[];
}

export interface PrivacyServiceDeps {
  repos: Repositories;
  devices: DeviceService;
  access: Pick<AccessService, "forgetUser" | "exportFor">;
  orgs: Pick<OrgService, "forgetUser" | "exportFor">;
  clock: Clock;
  logger: Logger;
}

/**
 * The user's own data rights: a full export, and deleting the account with all of its data. Both are
 * strictly scoped to the authenticated user id. The phone number itself is never stored, so the export
 * holds only its masked form.
 */
export class PrivacyService {
  constructor(private readonly deps: PrivacyServiceDeps) {}

  async exportData(userId: string): Promise<DataExport> {
    const { repos, clock } = this.deps;
    const user = await repos.users.get(userId);
    if (!user) throw notFound();

    const records: SyncRecord[] = [];
    let after = 0;
    for (;;) {
      const page = await repos.records.changesSince(userId, after, EXPORT_PAGE);
      for (const r of page) if (!r.deleted) records.push(toSyncRecord(r));
      const last = page[page.length - 1];
      if (!last || page.length < EXPORT_PAGE) break;
      after = last.seq;
    }

    const sessions = (await repos.sessions.listSessions(userId)).map((s) => ({
      id: s.id,
      deviceName: s.deviceName,
      clientKind: s.clientKind,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      expiresAt: s.expiresAt,
      revokedAt: s.revokedAt,
    }));
    const shareLinks = (await repos.shareLinks.listForUser(userId)).map((l) => ({
      id: l.id,
      reportId: l.reportId,
      createdAt: l.createdAt,
      expiresAt: l.expiresAt,
      revokedAt: l.revokedAt,
    }));

    return {
      format: "obda-export-v1",
      exportedAt: clock.now(),
      user: { id: user.id, phoneMasked: user.phoneMasked, createdAt: user.createdAt },
      sessions,
      records,
      shareLinks,
      devices: await this.deps.devices.list(userId),
      sharesReceived: await this.deps.access.exportFor(userId),
      organizations: await this.deps.orgs.exportFor(userId),
    };
  }

  /**
   * Deletes the account and everything that belongs to it: sessions and tokens (signs out every device),
   * share links, records (including tombstones), any pending login code, bound telematics devices (they
   * are released, with their telemetry and alerts deleted), and the user itself.
   * Irreversible. A later login with the same number creates a new, empty account.
   */
  async deleteAccount(userId: string): Promise<void> {
    const { repos, logger } = this.deps;
    const user = await repos.users.get(userId);
    if (!user) throw notFound();
    // Shares this user holds leave the devices' kid tables first; their own devices end their shares by
    // being released (a new ownership period starts with none).
    await this.deps.access.forgetUser(userId);
    // Memberships end too; an organization whose only owner this was is closed (its cars leave it).
    await this.deps.orgs.forgetUser(userId);
    await this.deps.devices.releaseAllForUser(userId);
    await repos.sessions.deleteAllForUser(userId);
    await repos.shareLinks.deleteAllForUser(userId);
    await repos.records.deleteAllForUser(userId);
    await repos.otpChallenges.delete(user.phoneKey);
    await repos.users.delete(userId);
    logger.info("account deleted", { userId });
  }
}
