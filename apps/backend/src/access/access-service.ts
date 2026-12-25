import { base64urlEncode, hexToBytes } from "@obda/core";
import type { CommandCode } from "@obda/protocol";
import { z } from "zod";
import type { AuthContext } from "../auth/session-service.js";
import type { AccessPolicy } from "../config.js";
import { deviceIdSchema } from "../devices/claim-code.js";
import type {
  AccessAuditEntry,
  AccessAuditEvent,
  AccessAuditStore,
  AccessGrantRecord,
  AccessInviteRecord,
  AccessStore,
  GrantEndReason,
} from "../ports/access.js";
import type { DeviceRecord, DeviceRepository, TelemetryStore } from "../ports/devices.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, keyedHash, randomToken, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { uuidSchema } from "../shared/schemas.js";
import type { RecordStore } from "../sync/record-store.js";
import type { OrgAccessSource } from "./org-service.js";
import {
  COMMAND_PERMISSION,
  type KidRole,
  type Role,
  SHARE_ROLES,
  type ShareRole,
  kidRoleForShare,
  roleAllows,
} from "./roles.js";

const HOUR = 3_600_000;
/**
 * Keys a car holds besides its owner's: family shares and organization members together. The owner and six
 * more fill one kid table message (1024 bytes, command-protocol §9); the device's 8 rows leave room for
 * recently revoked keys.
 */
export const MAX_KEY_SLOTS = 6;
const EXPIRY_PAGE = 100;
const EXPIRY_MAX_PAGES = 10;
/** `inv_` + 32 random bytes in base64url (crypto.randomToken). */
const INVITE_TOKEN_FORMAT = /^inv_[A-Za-z0-9_-]{43}$/;

export const createInviteSchema = z.strictObject({
  role: z.enum(SHARE_ROLES),
  /** Remote engine start/stop for this person (drivers only). Default off. */
  engineAllowed: z.boolean().optional(),
  /** How long the share lasts once accepted. Guests: default and maximum from the policy. */
  durationHours: z.number().int().min(1).max(8760).optional(),
  /** The owner's own name for the person ("Bat", "Ээж"); shown only to the owner. */
  label: z.string().trim().min(1).max(40).optional(),
  /** May see the car's position (LOCATE). Default: drivers yes, viewers and guests no. */
  locationAllowed: z.boolean().optional(),
});
export const setLocationSchema = z.strictObject({ allowed: z.boolean() });

/** The "may see the position" default of a role (owner's decision, SECURITY-REVIEW area 4). */
export function defaultLocationAllowed(role: ShareRole): boolean {
  return role === "driver";
}
export const acceptInviteSchema = z.strictObject({ token: z.string().min(1).max(128) });

/**
 * What one user may do with one device right now. `keySubject` is the `user_id` of their row in the device's
 * kid table (command-protocol §9): the owner's user id, or `grantSubject(grant id)` for a share, so each share has its
 * own kid and a person shared again after a revoke gets a new one (the device never un-revokes a kid).
 */
export interface EffectiveAccess {
  role: Role;
  kidRole: KidRole;
  keySubject: string;
  engineAllowed: boolean;
  /**
   * May see the car's position: LOCATE and location fields of results (the car's location consent applies
   * on top). Always for the owner and fleet members (their roles read the position; list views are separate);
   * the owner's switch for a family share.
   */
  locationAllowed: boolean;
  /** The share behind it; null for the owner and organization members. */
  grant: AccessGrantRecord | null;
  /**
   * An organization member whose role sends commands but who has no key on the car: its key slots are full
   * (MAX_KEY_SLOTS). Commands are refused with `no_key_slot`; the device would not know the key.
   */
  noKeySlot?: boolean;
}

/** One active share as the device's kid table holds it. */
export interface ActiveShareKey {
  keySubject: string;
  kidRole: KidRole;
}

/** What the command service and the kid table sync need. */
export interface AccessResolver {
  /** The caller's access to the device, or null when they have none. */
  resolve(userId: string, device: DeviceRecord): Promise<EffectiveAccess | null>;
  /**
   * The keys the device's table holds besides the owner's: active family shares (current owner period, not
   * ended, not past their end), oldest first, then organization members, at most MAX_KEY_SLOTS.
   */
  activeShareKeys(device: DeviceRecord): Promise<ActiveShareKey[]>;
}

/** Kid table sync hook (KID_SYNC=on). Never throws. */
export interface AccessKidHooks {
  deviceChanged(deviceId: string, trigger: "share"): Promise<void>;
}

/** The owner's view of one share. Times are epoch ms. */
export interface GrantView {
  grantId: string;
  role: ShareRole;
  engineAllowed: boolean;
  locationAllowed: boolean;
  /** Waiting for the owner to approve who joined (engine-enabled invites): no key, no command yet. */
  pending: boolean;
  label: string | null;
  createdAt: number;
  expiresAt: number | null;
}

export interface InviteView {
  inviteId: string;
  role: ShareRole;
  engineAllowed: boolean;
  locationAllowed: boolean;
  label: string | null;
  /** Length of the share once accepted, in hours; null = until revoked. */
  durationHours: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface DeviceAccessView {
  grants: GrantView[];
  invites: InviteView[];
  maxShares: number;
}

/** A device shared with the caller. No owner identity: they know who shared it with them. */
export interface SharedDeviceView {
  grantId: string;
  deviceId: string;
  role: ShareRole;
  engineAllowed: boolean;
  locationAllowed: boolean;
  /** Waiting for the owner's approval: no command yet. */
  pending: boolean;
  /** The commands this share may send (whitelist order). */
  commands: CommandCode[];
  createdAt: number;
  expiresAt: number | null;
  vehicle: { make: string | null; model: string | null; year: number | null } | null;
}

/**
 * One shared device for the remote control screen of the person it is shared with: what the share allows,
 * the device's state and only the newest telemetry the command buttons need (time, speed, motion; never a
 * position, which needs a LOCATE the role allows).
 */
export interface SharedDeviceDetailView extends SharedDeviceView {
  device: { status: DeviceRecord["status"]; locationConsent: boolean; lastSeenAt: number | null };
  latest: { ts: number; speedKmh: number | null; motion: boolean | null } | null;
}

export interface AccessServiceDeps {
  store: AccessStore;
  audit: AccessAuditStore;
  devices: DeviceRepository;
  /** Newest telemetry for the shared detail (the buttons' moving-car warning). */
  telemetry?: Pick<TelemetryStore, "latest">;
  records: Pick<RecordStore, "get">;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: AccessPolicy;
  kidSync?: AccessKidHooks;
  /** Fleets (docs/specs/access-control.md §6); attached after both services exist. */
  orgs?: OrgAccessSource;
}

const COMMANDS: readonly CommandCode[] = Object.keys(COMMAND_PERMISSION) as CommandCode[];

/**
 * True when this access may send the command (role matrix, the per-share engine switch and, for LOCATE, the
 * per-share position switch).
 */
export function accessAllowsCommand(access: EffectiveAccess, command: CommandCode): boolean {
  const permission = COMMAND_PERMISSION[command];
  if (!roleAllows(access.role, permission)) return false;
  if (command === "LOCATE" && !access.locationAllowed) return false;
  return permission !== "remote.engine" || access.engineAllowed;
}

/** An open share the owner has approved (engine-enabled invites wait for it): it holds a key. */
const isActiveGrant = (g: AccessGrantRecord, bindingId: string, now: number) =>
  isOpenGrant(g, bindingId, now) && g.approvedAt !== null;

const isOpenGrant = (g: AccessGrantRecord, bindingId: string, now: number) =>
  g.bindingId === bindingId && g.endedAt === null && (g.expiresAt === null || g.expiresAt > now);

const isOpenInvite = (i: AccessInviteRecord, bindingId: string, now: number) =>
  i.bindingId === bindingId && i.acceptedAt === null && i.cancelledAt === null && i.expiresAt > now;

/**
 * The kid-table `user_id` of a share: `g_` and the grant's 16 UUID bytes in base64url (24 characters). Short,
 * so the owner and seven shares still fit in one kid table message (1024 bytes, command-protocol §9).
 */
export function grantSubject(grantId: string): string {
  return `g_${base64urlEncode(hexToBytes(grantId.replaceAll("-", "")))}`;
}

/**
 * Sharing a car (family model, docs/specs/access-control.md): the owner invites someone with a single-use
 * link for one role (driver, viewer or guest), the invitee accepts it with their own account, and either of
 * them can end the share. Every change is audited and, with KID_SYNC=on, puts the share's key in the
 * device's kid table (or revokes it there). Shares belong to the current ownership period: a new owner
 * starts with none.
 *
 * Every owner call is scoped to the caller: a device they do not own is a 404, like the device API.
 */
export class AccessService implements AccessResolver {
  constructor(private readonly deps: AccessServiceDeps) {}

  /** KID_SYNC=on: the sync is built after this service (it reads the shares), so it is attached here. */
  attachKidSync(hooks: AccessKidHooks): void {
    this.deps.kidSync = hooks;
  }

  /** Organizations read the key slots from here and add their members' keys to them. */
  attachOrgs(orgs: OrgAccessSource): void {
    this.deps.orgs = orgs;
  }

  // --- resolver ------------------------------------------------------------------------------------------

  async resolve(userId: string, device: DeviceRecord): Promise<EffectiveAccess | null> {
    const binding = device.binding;
    if (binding === null) return null;
    if (binding.userId === userId) {
      return {
        role: "owner",
        kidRole: "owner",
        keySubject: userId,
        engineAllowed: true,
        locationAllowed: true,
        grant: null,
      };
    }
    const now = this.deps.clock.now();
    const grants = await this.deps.store.listOpenGrantsForGrantee(userId);
    // A share waiting for the owner's approval gives nothing yet.
    const grant = grants.find((g) => g.deviceId === device.id && isActiveGrant(g, binding.id, now));
    if (grant === undefined) return this.resolveOrg(userId, device);
    const engineAllowed = this.engineAllowed(grant);
    const access: EffectiveAccess = {
      role: grant.role,
      kidRole: kidRoleForShare(grant.role, engineAllowed),
      keySubject: grantSubject(grant.id),
      engineAllowed,
      locationAllowed: grant.locationAllowed,
      grant,
    };
    // Family shares come first in the car's table, so this only bites if the limits ever let more shares
    // than key slots exist: the device would refuse a key it does not hold, so the server refuses first.
    const keys = await this.activeShareKeys(device);
    return keys.some((k) => k.keySubject === access.keySubject) ? access : { ...access, noKeySlot: true };
  }

  async activeShareKeys(device: DeviceRecord): Promise<ActiveShareKey[]> {
    const binding = device.binding;
    if (binding === null) return [];
    const now = this.deps.clock.now();
    const shares = (await this.deps.store.listGrants(device.id, binding.id))
      .filter((g) => isActiveGrant(g, binding.id, now))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((g) => ({
        keySubject: grantSubject(g.id),
        kidRole: kidRoleForShare(g.role, this.engineAllowed(g)),
      }));
    // Family shares first (the owner chose them for this car), then fleet members in the order they joined.
    const members = (await this.deps.orgs?.deviceKeys(device)) ?? [];
    return [...shares, ...members.map((m) => ({ keySubject: m.keySubject, kidRole: m.kidRole }))].slice(
      0,
      MAX_KEY_SLOTS,
    );
  }

  /** Fleet access to the car; `noKeySlot` when the member's key did not fit in the car's table. */
  private async resolveOrg(userId: string, device: DeviceRecord): Promise<EffectiveAccess | null> {
    const access = (await this.deps.orgs?.resolveMember(userId, device)) ?? null;
    if (access === null) return null;
    const keys = await this.activeShareKeys(device);
    const { memberId: _memberId, ...rest } = access;
    return keys.some((k) => k.keySubject === access.keySubject) ? rest : { ...rest, noKeySlot: true };
  }

  /** Organization members holding a key on the car (their slots count against new shares). */
  private async memberKeyCount(device: DeviceRecord): Promise<number> {
    return ((await this.deps.orgs?.deviceKeys(device)) ?? []).length;
  }

  /** How many open family shares (with open invites) the car may hold now: the policy and the free key slots. */
  private async maxOpenShares(device: DeviceRecord): Promise<number> {
    return Math.max(
      0,
      Math.min(this.deps.policy.maxSharesPerDevice, MAX_KEY_SLOTS - (await this.memberKeyCount(device))),
    );
  }

  // --- owner ---------------------------------------------------------------------------------------------

  async createInvite(
    auth: AuthContext,
    rawDeviceId: string,
    input: z.output<typeof createInviteSchema>,
  ): Promise<InviteView & { token: string }> {
    const { store, limiter, clock, logger, policy } = this.deps;
    const device = await this.owned(auth.userId, rawDeviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    if (device.status !== "active") throw conflict("device_inactive");
    const engineAllowed = input.engineAllowed === true;
    if (engineAllowed && input.role !== "driver") throw badRequest("engine_not_for_role");
    if (engineAllowed && !policy.engineForShares) throw badRequest("engine_sharing_disabled");
    const grantTtlMs = this.grantTtl(input.role, input.durationHours);

    const rate = await limiter.hit(
      `access-invite:${auth.userId}:${device.id}`,
      policy.maxInvitesPerHour,
      HOUR,
    );
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    const now = clock.now();
    const maxOpen = await this.maxOpenShares(device);
    if ((await this.sharesInUse(device.id, binding.id, now)) >= maxOpen) throw conflict("too_many_shares");

    const token = randomToken("inv");
    const invite: AccessInviteRecord = {
      id: randomUuid(),
      deviceId: device.id,
      bindingId: binding.id,
      ownerUserId: auth.userId,
      tokenHash: this.tokenHash(token),
      role: input.role,
      engineAllowed,
      label: input.label ?? null,
      grantTtlMs,
      createdAt: now,
      expiresAt: now + policy.inviteTtlMs,
      acceptedAt: null,
      acceptedBy: null,
      cancelledAt: null,
      locationAllowed: input.locationAllowed ?? defaultLocationAllowed(input.role),
    };
    // Audited before the invite exists: no token is handed out without its audit line.
    await this.audit(
      "invite_created",
      auth,
      invite,
      null,
      null,
      grantTtlMs === null ? null : now + grantTtlMs,
      true,
    );
    // The store counts again and stores in one step: two requests racing for the last slot get one invite.
    if (!(await store.putInvite(invite, maxOpen))) {
      await this.audit("invite_cancelled", auth, invite, null, null, null);
      throw conflict("too_many_shares");
    }
    logger.info("access invite created", { inviteId: invite.id, deviceId: device.id, role: invite.role });
    return { ...inviteView(invite), token };
  }

  async listForDevice(userId: string, rawDeviceId: string): Promise<DeviceAccessView> {
    const device = await this.owned(userId, rawDeviceId);
    const binding = device.binding;
    if (binding === null) throw notFound();
    const now = this.deps.clock.now();
    const grants = (await this.deps.store.listGrants(device.id, binding.id)).filter((g) =>
      isOpenGrant(g, binding.id, now),
    );
    const invites = (await this.deps.store.listInvites(device.id, binding.id)).filter((i) =>
      isOpenInvite(i, binding.id, now),
    );
    return {
      grants: grants.map((g) => grantView(g, this.engineAllowed(g))),
      invites: invites.map(inviteView),
      maxShares: this.deps.policy.maxSharesPerDevice,
    };
  }

  async cancelInvite(auth: AuthContext, rawDeviceId: string, rawInviteId: string): Promise<void> {
    const device = await this.owned(auth.userId, rawDeviceId);
    const inviteId = uuidSchema.safeParse(rawInviteId);
    if (!inviteId.success) throw badRequest("invalid_id");
    const invite = await this.deps.store.getInvite(inviteId.data);
    if (!invite || invite.deviceId !== device.id || invite.bindingId !== device.binding?.id) throw notFound();
    if (!(await this.deps.store.cancelInvite(invite.id, this.deps.clock.now()))) throw notFound();
    await this.audit("invite_cancelled", auth, invite, null, null, null);
  }

  /**
   * Ends a share: the owner of the device revokes it, or the person it was shared with leaves it. Anyone
   * else gets a 404.
   */
  async endGrant(auth: AuthContext, rawDeviceId: string, rawGrantId: string): Promise<void> {
    const parsedDevice = deviceIdSchema.safeParse(rawDeviceId);
    const grantId = uuidSchema.safeParse(rawGrantId);
    if (!parsedDevice.success || !grantId.success) throw badRequest("invalid_id");
    const { store, devices, clock } = this.deps;
    const device = await devices.get(parsedDevice.data);
    const grant = await store.getGrant(grantId.data);
    const binding = device?.binding ?? null;
    if (!device || binding === null || !grant || grant.deviceId !== device.id) throw notFound();
    if (!isOpenGrant(grant, binding.id, clock.now())) throw notFound();
    const isOwner = binding.userId === auth.userId;
    const isGrantee = grant.granteeUserId === auth.userId;
    if (!isOwner && !isGrantee) throw notFound();
    const reason: GrantEndReason = isOwner ? "revoked" : "left";
    if (!(await store.endGrant(grant.id, clock.now(), reason))) throw notFound();
    await this.auditGrant(isOwner ? "grant_revoked" : "grant_left", auth, grant, null);
    this.deps.logger.info("access share ended", { grantId: grant.id, deviceId: device.id, reason });
    await this.deps.kidSync?.deviceChanged(device.id, "share");
  }

  /**
   * The owner approves the person who accepted an engine-enabled invite (they see who it is first): only now
   * does the share get its key and its commands. The route asks for a step-up made for this share.
   */
  async approveGrant(auth: AuthContext, rawDeviceId: string, rawGrantId: string): Promise<GrantView> {
    const { device, grant } = await this.ownedGrant(auth.userId, rawDeviceId, rawGrantId);
    if (grant.approvedAt !== null) throw conflict("already_approved");
    const now = this.deps.clock.now();
    if (!(await this.deps.store.approveGrant(grant.id, now))) throw notFound();
    await this.auditGrant("grant_approved", auth, grant, null);
    this.deps.logger.info("access share approved", { grantId: grant.id, deviceId: device.id });
    await this.deps.kidSync?.deviceChanged(device.id, "share");
    const approved = { ...grant, approvedAt: now };
    return grantView(approved, this.engineAllowed(approved));
  }

  /**
   * The owner's "may see the position" switch for one share. Turning it on asks for a step-up made for this
   * share (at the route); turning it off never does.
   */
  async setLocation(
    auth: AuthContext,
    rawDeviceId: string,
    rawGrantId: string,
    input: z.output<typeof setLocationSchema>,
  ): Promise<GrantView> {
    const { grant } = await this.ownedGrant(auth.userId, rawDeviceId, rawGrantId);
    if (grant.locationAllowed !== input.allowed) {
      if (!(await this.deps.store.setLocationAllowed(grant.id, input.allowed))) throw notFound();
      await this.auditGrant(
        "grant_location_changed",
        auth,
        grant,
        `location=${input.allowed ? "on" : "off"}`,
      );
    }
    const next = { ...grant, locationAllowed: input.allowed };
    return grantView(next, this.engineAllowed(next));
  }

  // --- invitee -------------------------------------------------------------------------------------------

  async accept(auth: AuthContext, input: z.output<typeof acceptInviteSchema>): Promise<SharedDeviceView> {
    const { store, devices, limiter, clock, logger, policy } = this.deps;
    // Every try counts, so tokens cannot be guessed; unknown, used, cancelled and expired look alike.
    const rate = await limiter.hit(`access-accept:${auth.userId}`, policy.maxAcceptsPerHour, HOUR);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    if (!INVITE_TOKEN_FORMAT.test(input.token)) throw notFound();
    const now = clock.now();
    const invite = await store.getInviteByTokenHash(this.tokenHash(input.token));
    if (!invite || !isOpenInvite(invite, invite.bindingId, now)) throw notFound();
    const device = await devices.get(invite.deviceId);
    const binding = device?.binding ?? null;
    // The car changed hands since the invite was made: the new owner shared nothing.
    if (!device || binding === null || binding.id !== invite.bindingId) throw notFound();
    if (device.status !== "active") throw conflict("device_inactive");
    if (binding.userId === auth.userId) throw conflict("own_device");
    const openGrants = (await store.listGrants(device.id, binding.id)).filter((g) =>
      isOpenGrant(g, binding.id, now),
    );
    if (openGrants.some((g) => g.granteeUserId === auth.userId)) throw conflict("already_shared");
    const maxOpen = await this.maxOpenShares(device);
    if (openGrants.length >= maxOpen) throw conflict("too_many_shares");

    const grant: AccessGrantRecord = {
      id: randomUuid(),
      deviceId: device.id,
      bindingId: binding.id,
      ownerUserId: invite.ownerUserId,
      granteeUserId: auth.userId,
      role: invite.role,
      engineAllowed: invite.engineAllowed,
      label: invite.label,
      createdAt: now,
      expiresAt: invite.grantTtlMs === null ? null : now + invite.grantTtlMs,
      endedAt: null,
      endReason: null,
      inviteId: invite.id,
      locationAllowed: invite.locationAllowed,
      // Engine start goes to whoever holds the code: the owner first sees and approves who that is.
      approvedAt: invite.engineAllowed && policy.engineForShares ? null : now,
    };
    // The store re-checks the invite's end and the number of open shares and stores in one step.
    if (!(await store.accept(invite.id, grant, maxOpen))) {
      const again = await store.getInvite(invite.id);
      const later = clock.now();
      if (again === null || !isOpenInvite(again, again.bindingId, later)) throw notFound();
      const open = (await store.listGrants(device.id, binding.id)).filter((g) =>
        isOpenGrant(g, binding.id, later),
      );
      if (open.some((g) => g.granteeUserId === auth.userId)) throw conflict("already_shared");
      throw conflict("too_many_shares");
    }
    await this.audit("invite_accepted", auth, invite, grant.id, auth.userId, grant.expiresAt);
    logger.info("access invite accepted", { inviteId: invite.id, grantId: grant.id, deviceId: device.id });
    if (grant.approvedAt !== null) await this.deps.kidSync?.deviceChanged(device.id, "share");
    return this.sharedView(grant, device);
  }

  async listShared(userId: string): Promise<SharedDeviceView[]> {
    const now = this.deps.clock.now();
    const out: SharedDeviceView[] = [];
    for (const g of await this.deps.store.listOpenGrantsForGrantee(userId)) {
      const device = await this.deps.devices.get(g.deviceId);
      const binding = device?.binding ?? null;
      if (!device || binding === null || !isOpenGrant(g, binding.id, now)) continue;
      out.push(await this.sharedView(g, device));
    }
    return out;
  }

  /** One device shared with the caller (an open share of the current ownership period); 404 otherwise. */
  async sharedDetail(userId: string, rawDeviceId: string): Promise<SharedDeviceDetailView> {
    const parsed = deviceIdSchema.safeParse(rawDeviceId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    const binding = device?.binding ?? null;
    if (!device || binding === null) throw notFound();
    const now = this.deps.clock.now();
    const grant = (await this.deps.store.listOpenGrantsForGrantee(userId)).find(
      (g) => g.deviceId === device.id && isOpenGrant(g, binding.id, now),
    );
    if (grant === undefined) throw notFound();
    const point = (await this.deps.telemetry?.latest(device.id, binding.id)) ?? null;
    return {
      ...(await this.sharedView(grant, device)),
      device: {
        status: device.status,
        locationConsent: binding.locationConsent,
        lastSeenAt: device.lastSeenAt,
      },
      latest: point === null ? null : { ts: point.ts, speedKmh: point.speedKmh, motion: point.motion },
    };
  }

  // --- jobs and account deletion -----------------------------------------------------------------------

  /** Ends shares past their end date and syncs each device's kid table. Returns how many ended. */
  async expireDue(): Promise<number> {
    const { store, clock } = this.deps;
    let ended = 0;
    const touched = new Set<string>();
    for (let page = 0; page < EXPIRY_MAX_PAGES; page++) {
      const due = await store.listExpired(clock.now(), EXPIRY_PAGE);
      for (const g of due) {
        if (await store.endGrant(g.id, clock.now(), "expired")) {
          ended += 1;
          touched.add(g.deviceId);
          await this.auditGrant("grant_expired", null, g, null);
        }
      }
      if (due.length < EXPIRY_PAGE) break;
    }
    for (const deviceId of touched) await this.deps.kidSync?.deviceChanged(deviceId, "share");
    if (ended > 0) this.deps.logger.info("access shares expired", { ended });
    return ended;
  }

  /**
   * Account deletion: ends every share the user holds (their keys leave the devices' tables). The devices
   * they own are released by the device service, which ends their shares with the ownership period.
   */
  async forgetUser(userId: string): Promise<void> {
    const touched = new Set<string>();
    for (const g of await this.deps.store.listOpenGrantsForGrantee(userId)) {
      if (await this.deps.store.endGrant(g.id, this.deps.clock.now(), "account_deleted")) {
        touched.add(g.deviceId);
        await this.auditGrant("grant_ended", null, g, "account_deleted");
      }
    }
    for (const deviceId of touched) await this.deps.kidSync?.deviceChanged(deviceId, "share");
  }

  /**
   * The car's ownership period ended (unbind, the owner's account deleted): its open shares end with
   * `owner_changed` (or `account_deleted`) and its open invites are cancelled, so the rows say what the
   * binding check already enforces and the audit shows when the shares stopped. The device service syncs the
   * kid table itself.
   */
  async ownershipEnded(
    deviceId: string,
    bindingId: string,
    reason: "owner_changed" | "account_deleted",
  ): Promise<void> {
    const { store, clock } = this.deps;
    for (const g of await store.listGrants(deviceId, bindingId)) {
      if (g.endedAt === null && (await store.endGrant(g.id, clock.now(), reason))) {
        await this.auditGrant("grant_ended", null, g, reason);
      }
    }
    for (const i of await store.listInvites(deviceId, bindingId)) {
      if (i.acceptedAt === null && i.cancelledAt === null && (await store.cancelInvite(i.id, clock.now()))) {
        await this.audit("invite_cancelled", null, i, null, null, null);
      }
    }
  }

  /** Shares the user holds now, for the data export (not those of an ownership period that has ended). */
  async exportFor(userId: string): Promise<GrantView[]> {
    const now = this.deps.clock.now();
    const out: GrantView[] = [];
    for (const g of await this.deps.store.listOpenGrantsForGrantee(userId)) {
      const binding = (await this.deps.devices.get(g.deviceId))?.binding ?? null;
      if (binding === null || !isOpenGrant(g, binding.id, now)) continue;
      out.push(grantView({ ...g, label: null }, this.engineAllowed(g)));
    }
    return out;
  }

  // --- internals ----------------------------------------------------------------------------------------

  private engineAllowed(g: AccessGrantRecord): boolean {
    return g.role === "driver" && g.engineAllowed && this.deps.policy.engineForShares;
  }

  private grantTtl(role: ShareRole, durationHours: number | undefined): number | null {
    const { policy } = this.deps;
    if (role === "guest") {
      const ttl = durationHours === undefined ? policy.guestDefaultTtlMs : durationHours * HOUR;
      if (ttl > policy.guestMaxTtlMs) throw badRequest("duration_too_long");
      return ttl;
    }
    if (durationHours === undefined) return null;
    if (durationHours * HOUR > policy.grantMaxTtlMs) throw badRequest("duration_too_long");
    return durationHours * HOUR;
  }

  /** Open shares plus open invites of the ownership period: both will take a row of the kid table. */
  private async sharesInUse(deviceId: string, bindingId: string, now: number): Promise<number> {
    const grants = await this.deps.store.listGrants(deviceId, bindingId);
    const invites = await this.deps.store.listInvites(deviceId, bindingId);
    return (
      grants.filter((g) => isOpenGrant(g, bindingId, now)).length +
      invites.filter((i) => isOpenInvite(i, bindingId, now)).length
    );
  }

  /** An open share of the caller's own device (current ownership period); 404 otherwise. */
  private async ownedGrant(
    userId: string,
    rawDeviceId: string,
    rawGrantId: string,
  ): Promise<{ device: DeviceRecord; grant: AccessGrantRecord }> {
    const device = await this.owned(userId, rawDeviceId);
    const grantId = uuidSchema.safeParse(rawGrantId);
    if (!grantId.success) throw badRequest("invalid_id");
    const grant = await this.deps.store.getGrant(grantId.data);
    const binding = device.binding;
    if (!grant || binding === null || grant.deviceId !== device.id) throw notFound();
    if (!isOpenGrant(grant, binding.id, this.deps.clock.now())) throw notFound();
    return { device, grant };
  }

  /** The caller's own device (current owner); 404 otherwise. */
  private async owned(userId: string, rawId: string): Promise<DeviceRecord> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device || device.binding === null || device.binding.userId !== userId) throw notFound();
    return device;
  }

  private tokenHash(token: string): string {
    return keyedHash(this.deps.keys.share, "access-invite", token);
  }

  private async sharedView(g: AccessGrantRecord, device: DeviceRecord): Promise<SharedDeviceView> {
    const engineAllowed = this.engineAllowed(g);
    const access: EffectiveAccess = {
      role: g.role,
      kidRole: kidRoleForShare(g.role, engineAllowed),
      keySubject: grantSubject(g.id),
      engineAllowed,
      locationAllowed: g.locationAllowed,
      grant: g,
    };
    const pending = g.approvedAt === null;
    let vehicle: SharedDeviceView["vehicle"] = null;
    const binding = device.binding;
    if (binding !== null) {
      const v = await this.deps.records.get(binding.userId, "vehicle", binding.vehicleId);
      if (v?.data && !v.deleted) vehicle = { make: v.data.make, model: v.data.model, year: v.data.year };
    }
    return {
      grantId: g.id,
      deviceId: device.id,
      role: g.role,
      engineAllowed,
      locationAllowed: g.locationAllowed,
      pending,
      commands: pending ? [] : COMMANDS.filter((c) => accessAllowsCommand(access, c)),
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      vehicle,
    };
  }

  private async audit(
    event: AccessAuditEvent,
    auth: AuthContext | null,
    invite: AccessInviteRecord,
    grantId: string | null,
    granteeUserId: string | null,
    expiresAt: number | null,
    required = false,
  ): Promise<void> {
    await this.append(required, {
      id: randomUuid(),
      at: this.deps.clock.now(),
      event,
      actorUserId: auth?.userId ?? null,
      sessionId: auth?.sessionId ?? null,
      deviceId: invite.deviceId,
      bindingId: invite.bindingId,
      inviteId: invite.id,
      grantId,
      granteeUserId,
      role: invite.role,
      engineAllowed: invite.engineAllowed,
      expiresAt,
      reason: null,
    });
  }

  private async auditGrant(
    event: AccessAuditEvent,
    auth: AuthContext | null,
    g: AccessGrantRecord,
    reason: string | null,
  ): Promise<void> {
    await this.append(false, {
      id: randomUuid(),
      at: this.deps.clock.now(),
      event,
      actorUserId: auth?.userId ?? null,
      sessionId: auth?.sessionId ?? null,
      deviceId: g.deviceId,
      bindingId: g.bindingId,
      inviteId: g.inviteId,
      grantId: g.id,
      granteeUserId: g.granteeUserId,
      role: g.role,
      engineAllowed: g.engineAllowed,
      expiresAt: g.expiresAt,
      reason,
    });
  }

  /**
   * `required`: a failed write stops the request (nothing was changed yet). Otherwise the change is done
   * already (a share ended must still leave the device): the failure is logged, not hidden.
   */
  private async append(required: boolean, entry: AccessAuditEntry): Promise<void> {
    try {
      await this.deps.audit.append(entry);
    } catch (err) {
      this.deps.logger.error("access audit write failed", {
        event: entry.event,
        error: err instanceof Error ? err.name : typeof err,
      });
      if (required) throw new ApiError(500, "audit_failed");
    }
  }
}

function grantView(g: AccessGrantRecord, engineAllowed: boolean): GrantView {
  return {
    grantId: g.id,
    role: g.role,
    engineAllowed,
    locationAllowed: g.locationAllowed,
    pending: g.approvedAt === null,
    label: g.label,
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
  };
}

function inviteView(i: AccessInviteRecord): InviteView {
  return {
    inviteId: i.id,
    role: i.role,
    engineAllowed: i.engineAllowed,
    locationAllowed: i.locationAllowed,
    label: i.label,
    durationHours: i.grantTtlMs === null ? null : i.grantTtlMs / HOUR,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
  };
}
