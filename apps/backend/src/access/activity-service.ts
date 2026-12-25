import type { CommandCode } from "@obda/protocol";
import { deviceIdSchema } from "../devices/claim-code.js";
import type { AccessAuditStore, AccessStore } from "../ports/access.js";
import type { CommandAuditStore } from "../ports/commands.js";
import type { DeviceRecord, DeviceRepository } from "../ports/devices.js";
import type { OrgAuditStore, OrgStore } from "../ports/orgs.js";
import { badRequest, notFound } from "../shared/errors.js";
import type { OrgRole, ShareRole } from "./roles.js";

/** How many entries one look returns (newest first). */
export const ACTIVITY_LIMIT = 100;

/** Who did something, as the car's owner may see it: never another person's account id or phone. */
export type ActivityActor =
  | { kind: "you" }
  | { kind: "share"; grantId: string; role: ShareRole; label: string | null }
  | { kind: "member"; orgId: string; orgName: string; role: OrgRole; label: string | null }
  /** The server's own jobs (expiry, an ownership period ending). */
  | { kind: "system" }
  /** Someone who no longer has any share or membership that names them. */
  | { kind: "other" };

/** The command events the feed shows (asked, refused before sending, answered by the car, never answered). */
const COMMAND_EVENTS = new Set(["created", "denied", "completed", "expired"]);

export interface ActivityEntry {
  at: number;
  /** `command`: a remote command; `access`: a family share changed; `fleet`: the car's fleet link changed. */
  source: "command" | "access" | "fleet";
  event: string;
  actor: ActivityActor;
  command?: CommandCode;
  /** Command status after the event (`succeeded`, `rejected`, …). */
  status?: string;
  /** Device or server reason (`role_not_allowed`, `PRECOND`, …). */
  reason?: string;
  /** Access events: the share's role. */
  shareRole?: ShareRole;
  /** Fleet events: the organization. */
  orgName?: string;
  /** Fleet events: short machine-readable detail (`engine=on`). Never a token. */
  detail?: string;
}

export interface ActivityServiceDeps {
  devices: DeviceRepository;
  commandAudit: Pick<CommandAuditStore, "listForDevice">;
  accessAudit: Pick<AccessAuditStore, "listForDevice">;
  orgAudit: Pick<OrgAuditStore, "listForDevice">;
  access: Pick<AccessStore, "listGrants">;
  orgs: Pick<OrgStore, "getOrg" | "listMembers">;
}

/**
 * The car owner's activity feed (SECURITY-REVIEW area 4): what the people they shared the car with, and the
 * members of a fleet it is in, did with it: which command, when, with what result; plus share and fleet
 * changes. Only the current ownership period: a new owner never sees an earlier owner's history. Owner only;
 * anyone else gets a 404.
 */
export class ActivityService {
  constructor(private readonly deps: ActivityServiceDeps) {}

  async forOwner(userId: string, rawDeviceId: string): Promise<ActivityEntry[]> {
    const parsed = deviceIdSchema.safeParse(rawDeviceId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    const binding = device?.binding ?? null;
    if (!device || binding === null || binding.userId !== userId) throw notFound();
    const actors = await this.actors(device, userId);
    const out: ActivityEntry[] = [];

    for (const e of await this.deps.commandAudit.listForDevice(device.id, ACTIVITY_LIMIT * 4)) {
      // The command audit has no ownership period: its time does it (claimedAt starts the period).
      if (e.at < binding.claimedAt || !COMMAND_EVENTS.has(e.event)) continue;
      out.push({
        at: e.at,
        source: "command",
        event: e.event,
        actor: await actors.of(e.userId),
        command: e.command,
        ...(e.status === null ? {} : { status: e.status }),
        ...(e.reason === null ? {} : { reason: e.reason }),
      });
    }
    for (const e of await this.deps.accessAudit.listForDevice(device.id, ACTIVITY_LIMIT)) {
      if (e.bindingId !== binding.id) continue;
      out.push({
        at: e.at,
        source: "access",
        event: e.event,
        actor: e.actorUserId === null ? { kind: "system" } : await actors.of(e.actorUserId),
        shareRole: e.role,
        ...(e.reason === null ? {} : { reason: e.reason }),
      });
    }
    for (const e of await this.deps.orgAudit.listForDevice(device.id, ACTIVITY_LIMIT)) {
      if (e.bindingId !== binding.id) continue;
      const org = e.orgId === null ? null : await this.deps.orgs.getOrg(e.orgId);
      out.push({
        at: e.at,
        source: "fleet",
        event: e.event,
        actor: e.actorUserId === null ? { kind: "system" } : await actors.of(e.actorUserId),
        ...(org === null ? {} : { orgName: org.name }),
        ...(e.detail === null ? {} : { detail: e.detail }),
      });
    }
    return out.sort((a, b) => b.at - a.at).slice(0, ACTIVITY_LIMIT);
  }

  /** Names for the people of this ownership period: the owner, family shares, members of linked fleets. */
  private async actors(
    device: DeviceRecord,
    ownerId: string,
  ): Promise<{ of(userId: string): Promise<ActivityActor> }> {
    const binding = device.binding;
    const grants = binding === null ? [] : await this.deps.access.listGrants(device.id, binding.id);
    const orgIds = new Set<string>();
    for (const e of await this.deps.orgAudit.listForDevice(device.id, ACTIVITY_LIMIT * 4)) {
      if (e.orgId !== null && e.bindingId === binding?.id) orgIds.add(e.orgId);
    }
    const members: ActivityActor[] = [];
    const memberUsers: string[] = [];
    for (const orgId of orgIds) {
      const org = await this.deps.orgs.getOrg(orgId);
      if (org === null) continue;
      for (const m of await this.deps.orgs.listMembers(orgId)) {
        memberUsers.push(m.userId);
        members.push({ kind: "member", orgId, orgName: org.name, role: m.role, label: m.label });
      }
    }
    return {
      of: async (userId: string): Promise<ActivityActor> => {
        if (userId === ownerId) return { kind: "you" };
        // The newest share or membership naming them (grants come newest first; members oldest first).
        const g = grants.find((x) => x.granteeUserId === userId);
        if (g !== undefined) return { kind: "share", grantId: g.id, role: g.role, label: g.label };
        const i = memberUsers.lastIndexOf(userId);
        return i >= 0 ? (members[i] ?? { kind: "other" }) : { kind: "other" };
      },
    };
  }
}
