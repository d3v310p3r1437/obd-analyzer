import { generateKeyPairSync } from "node:crypto";
import type { CommandEnvelope, KidTableEnvelope } from "@obda/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_KEY_SLOTS } from "../src/access/access-service.js";
import { memberSubject, orgKeySubject } from "../src/access/org-service.js";
import {
  ORG_ASSIGNABLE,
  ORG_KIND_ROLES,
  ORG_ROLES,
  type OrgRole,
  kidRoleForOrg,
  orgMatrixRole,
  roleAllows,
} from "../src/access/roles.js";
import { LocalDevCommandSigner } from "../src/adapters/command-signer.js";
import { MemoryKidSyncAuditStore, MemoryKidSyncStore } from "../src/adapters/memory-kid-sync.js";
import { MemoryOrgAuditStore, MemoryOrgStore } from "../src/adapters/memory-orgs.js";
import { createPgDataStores } from "../src/adapters/postgres/core.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { PgOrgAuditStore, PgOrgStore } from "../src/adapters/postgres/orgs.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import type { AuthContext } from "../src/auth/session-service.js";
import { userKid } from "../src/commands/schema.js";
import { DEFAULT_ACCESS_POLICY, DEFAULT_ORG_POLICY, loadConfig } from "../src/config.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import type {
  OrgAuditStore,
  OrgDeviceLinkRecord,
  OrgMemberInviteRecord,
  OrgMemberRecord,
  OrgStore,
  ServiceTokenRecord,
} from "../src/ports/orgs.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";
import {
  FakeMqttTransport,
  TEST_SECRET,
  type TestApp,
  createTestApp,
  errorCode,
  login,
  randomPhone,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const CODE = "7K3M-9QX2-H4TB";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SIGNER = { COMMAND_SIGNER: "local-dev", COMMAND_SIGNER_KEY_FILE: "/run/obda/dev-command-key.pem" };
const KEY_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

interface Setup {
  app: TestApp;
  transport: FakeMqttTransport;
  /** Owns the car and the fleet. */
  boss: AuthContext;
  user: () => Promise<AuthContext>;
}

async function setup(env: Record<string, string> = {}): Promise<Setup> {
  const transport = new FakeMqttTransport();
  const app = createTestApp(
    { ...SIGNER, KID_SYNC: "on", ...env },
    {
      commandSigner: LocalDevCommandSigner.fromPem(KEY_PEM),
      mqttTransport: transport,
      kidSyncStores: { store: new MemoryKidSyncStore(), audit: new MemoryKidSyncAuditStore() },
    },
  );
  const user = async () => {
    const u = await login(app, randomPhone());
    return app.api.authenticate(`Bearer ${u.tokens.accessToken}`);
  };
  const boss = await user();
  const car = await app.services.vehicles.create(boss.userId, {
    name: "Truck 1",
    make: "Hyundai",
    model: "Porter",
    year: 2019,
  });
  await app.services.devices.register({
    deviceId: DEVICE,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    claimCode: normalizeClaimCode(CODE),
  });
  await app.api.claimDevice(boss, {
    deviceId: DEVICE,
    claimCode: CODE,
    vehicleId: car.id,
    locationConsent: true,
  });
  return { app, transport, boss, user };
}

/** A fleet with one group, the car in it. */
async function fleet(s: Setup) {
  const org = await s.app.api.createOrg(s.boss, { kind: "fleet", name: "Hurdan Delivery" });
  const group = await s.app.api.createOrgGroup(s.boss, org.orgId, { name: "Darkhan" });
  await s.app.step.addOrgDevice(s.boss, org.orgId, { deviceId: DEVICE, groupId: group.groupId });
  return { orgId: org.orgId, groupId: group.groupId };
}

/** `by` invites a new person for `role` (and groups); the person accepts. */
async function join(
  s: Setup,
  orgId: string,
  by: AuthContext,
  role: OrgRole,
  groupIds: string[] = [],
): Promise<{ auth: AuthContext; memberId: string }> {
  // Members get keys in the order they joined: a millisecond apart keeps that order stable.
  s.app.clock.advance(1);
  const invite = await s.app.step.createOrgInvite(by, orgId, { role, groupIds });
  const auth = await s.user();
  const joined = await s.app.api.acceptOrgInvite(auth, { token: invite.token });
  return { auth, memberId: joined.memberId };
}

let n = 0;
const command = (s: Setup, who: AuthContext, cmd: string) =>
  s.app.step.createCommand(who, DEVICE, {
    command: cmd,
    idempotencyKey: `org-command-${String(++n).padStart(8, "0")}`,
    ...(cmd === "ENGINE_START" ? { params: { garage_ack: true }, confirm: true } : {}),
    ...(cmd === "UNLOCK" || cmd === "ENGINE_STOP" ? { confirm: true } : {}),
  });

function lastTable(s: Setup): KidTableEnvelope {
  const m = s.transport.published.filter((p) => p.topic === `v1/dev/${DEVICE}/admin`).at(-1);
  if (m === undefined) throw new Error("no kid table");
  return JSON.parse(m.payload) as KidTableEnvelope;
}

function lastCommand(s: Setup): CommandEnvelope {
  const m = s.transport.published.filter((p) => p.topic === `v1/dev/${DEVICE}/cmd`).at(-1);
  if (m === undefined) throw new Error("no command");
  return JSON.parse(m.payload) as CommandEnvelope;
}

/** The fleet's two possible keys on the car (one per role class, SECURITY-REVIEW area 4). */
async function fleetKeys(s: Setup, orgId: string): Promise<{ base: string; engine: string }> {
  const { linkId } = await s.app.api.getOrgDevice(s.boss, orgId, DEVICE);
  return { base: orgKeySubject(linkId, "base"), engine: orgKeySubject(linkId, "engine") };
}

const activeKids = (s: Setup) =>
  lastTable(s)
    .payload.kids.filter((k) => !k.revoked)
    .map((k) => ({ user_id: k.user_id, role: k.role }));

describe("organization roles (docs/specs/access-control.md §6)", () => {
  it("never lets anyone hand out a role above their own", () => {
    const rank: Record<OrgRole, number> = {
      owner: 6,
      admin: 5,
      fleet_manager: 4,
      supervisor: 3,
      mechanic: 3,
      driver: 2,
      viewer: 1,
    };
    for (const r of ORG_ROLES) {
      for (const given of ORG_ASSIGNABLE[r]) expect(rank[given]).toBeLessThan(rank[r]);
    }
    expect(ORG_ASSIGNABLE.admin).not.toContain("admin");
    expect(ORG_ASSIGNABLE.fleet_manager).toEqual(["driver", "viewer"]);
    expect(ORG_KIND_ROLES.workshop).toEqual(["owner", "admin", "mechanic"]);
  });

  it("maps members onto the device key roles; only fleet managers and drivers can get engine start", () => {
    expect(kidRoleForOrg("viewer", true)).toBe("viewer");
    expect(kidRoleForOrg("supervisor", true)).toBe("viewer");
    expect(kidRoleForOrg("driver", false)).toBe("driver");
    expect(kidRoleForOrg("driver", true)).toBe("owner");
    expect(kidRoleForOrg("fleet_manager", true)).toBe("owner");
    expect(kidRoleForOrg("admin", true)).toBe("driver");
    expect(kidRoleForOrg("owner", true)).toBe("driver");
    expect(kidRoleForOrg("mechanic", true)).toBeNull();
    // The organization's owner is not the car's owner.
    expect(roleAllows(orgMatrixRole("owner"), "remote.engine")).toBe(false);
    expect(roleAllows(orgMatrixRole("owner"), "account.transfer")).toBe(false);
  });

  it("keeps its defaults in one place and takes the numbers from the environment", () => {
    const c = loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET });
    expect(c.orgs).toEqual(DEFAULT_ORG_POLICY);
    const custom = loadConfig({
      NODE_ENV: "test",
      SERVER_SECRET: TEST_SECRET,
      ORGS_ENABLED: "0",
      ORGS_ENGINE_FOR_MEMBERS: "0",
      ORGS_SERVICE_DEFAULT_TTL_SECONDS: "7200",
    });
    expect(custom.orgs).toMatchObject({
      enabled: false,
      engineForMembers: false,
      serviceDefaultTtlMs: 2 * HOUR,
    });
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        SERVER_SECRET: TEST_SECRET,
        ORGS_SERVICE_DEFAULT_TTL_SECONDS: String(8 * 24 * 3600),
      }),
    ).toThrow(/ORGS_SERVICE_DEFAULT_TTL_SECONDS/);
  });
});

describe("a fleet", () => {
  it("gives the drivers of the car's group the fleet's key; engine only with the car owner's switch", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const manager = await join(s, orgId, s.boss, "fleet_manager", [groupId]);
    const driver = await join(s, orgId, manager.auth, "driver", [groupId]);
    const keys = await fleetKeys(s, orgId);

    expect((await command(s, driver.auth, "LOCK")).status).toBe("sent");
    expect(lastCommand(s).payload.kid).toBe(userKid(s.app.services.keys, DEVICE, keys.base, 1));
    expect(await errorCode(command(s, driver.auth, "ENGINE_START"))).toBe("403 role_not_allowed");
    // One key for the whole fleet's members without engine start, however many there are.
    expect(activeKids(s)).toEqual([
      { user_id: s.boss.userId, role: "owner" },
      { user_id: keys.base, role: "driver" },
    ]);
    // The server still names who sent it: the command record and its audit carry the member.
    const audit = await s.app.repos.commandAudit.listForDevice(DEVICE, 5);
    expect(audit.find((e) => e.event === "created")?.userId).toBe(driver.auth.userId);

    // Only the car's owner turns engine start on, for one member.
    expect(
      await errorCode(
        s.app.step.setOrgEngine(manager.auth, orgId, DEVICE, { memberId: driver.memberId, allowed: true }),
      ),
    ).toBe("404 not_found");
    const view = await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, {
      memberId: driver.memberId,
      allowed: true,
    });
    expect(view.engineMemberIds).toEqual([driver.memberId]);
    expect(activeKids(s)).toEqual([
      { user_id: s.boss.userId, role: "owner" },
      { user_id: keys.base, role: "driver" },
      { user_id: keys.engine, role: "owner" },
    ]);
    expect((await command(s, driver.auth, "ENGINE_START")).status).toBe("sent");
    expect(lastCommand(s).payload.kid).toBe(userKid(s.app.services.keys, DEVICE, keys.engine, 1));
    expect((await s.app.api.getOrgDevice(driver.auth, orgId, DEVICE)).commands).toContain("ENGINE_START");

    const supervisor = await join(s, orgId, s.boss, "supervisor", [groupId]);
    expect(await errorCode(command(s, supervisor.auth, "LOCK"))).toBe("403 role_not_allowed");
    expect((await command(s, supervisor.auth, "STATUS")).status).toBe("sent");
    expect(
      await errorCode(
        s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: supervisor.memberId, allowed: true }),
      ),
    ).toBe("400 engine_not_for_role");
  });

  it("shows each member only the cars of their groups and only the fields their role may read", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const other = await s.app.api.createOrgGroup(s.boss, orgId, { name: "Erdenet" });
    const device = await s.app.repos.devices.get(DEVICE);
    await s.app.repos.telemetry.append({
      deviceId: DEVICE,
      bindingId: device?.binding?.id ?? "",
      ts: s.app.clock.now(),
      receivedAt: s.app.clock.now(),
      powerState: "DRIVING",
      batteryMv: 12600,
      ignition: true,
      latE7: 479_000_000,
      lonE7: 1_069_000_000,
      speedKmh: 42,
      dtcs: ["P0420"],
      motion: true,
      coolantC: 90,
    });
    const sampledAt = s.app.clock.now();
    const viewer = await join(s, orgId, s.boss, "viewer", [groupId]);
    const elsewhere = await join(s, orgId, s.boss, "supervisor", [other.groupId]);
    const admin = await join(s, orgId, s.boss, "admin");
    const stranger = await s.user();

    const seen = await s.app.api.getOrgDevice(viewer.auth, orgId, DEVICE);
    expect(seen).toMatchObject({ deviceId: DEVICE, groupId, commands: ["STATUS", "LOCATE"], keySlot: true });
    expect(seen.vehicle).toEqual({ make: "Hyundai", model: "Porter", year: 2019 });
    // No live position in a viewer's list view: they read it with an audited LOCATE.
    expect(seen.latest).toEqual({ ts: sampledAt, speedKmh: 42, motion: true, dtcs: ["P0420"] });
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    expect((await s.app.api.getOrgDevice(driver.auth, orgId, DEVICE)).latest).toMatchObject({
      latE7: 479_000_000,
      lonE7: 1_069_000_000,
    });
    expect((await s.app.api.listOrgDevices(driver.auth, orgId))[0]?.latest?.latE7).toBe(479_000_000);
    const forBoss = (await s.app.api.listOrgDevices(s.boss, orgId))[0]?.latest;
    expect(forBoss?.latE7).toBeUndefined();
    expect((await command(s, viewer.auth, "LOCATE")).status).toBe("sent");
    expect(seen.engineMemberIds).toBeUndefined();
    expect(await s.app.api.listOrgDevices(elsewhere.auth, orgId)).toEqual([]);
    expect(await errorCode(s.app.api.getOrgDevice(elsewhere.auth, orgId, DEVICE))).toBe("404 not_found");
    expect(await errorCode(s.app.api.getOrg(stranger, orgId))).toBe("404 not_found");
    expect(await errorCode(s.app.api.listOrgDevices(stranger, orgId))).toBe("404 not_found");
    expect(await errorCode(command(s, stranger, "STATUS"))).toBe("404 not_found");

    // An admin sees every car but holds no key on one until they join its group.
    const adminView = await s.app.api.getOrgDevice(admin.auth, orgId, DEVICE);
    expect(adminView.commands).toEqual([]);
    expect(adminView.latest?.batteryMv).toBe(12600);
    expect(adminView.latest?.latE7).toBeUndefined();
    expect(await errorCode(command(s, admin.auth, "LOCK"))).toBe("404 not_found");
    await s.app.api.updateOrgMember(s.boss, orgId, admin.memberId, { groupIds: [groupId] });
    expect((await command(s, admin.auth, "LOCK")).status).toBe("sent");
    expect(await errorCode(command(s, admin.auth, "ENGINE_START"))).toBe("403 role_not_allowed");
  });

  it("refuses to hand out more than one holds", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const other = await s.app.api.createOrgGroup(s.boss, orgId, { name: "Erdenet" });
    const admin = await join(s, orgId, s.boss, "admin");
    const manager = await join(s, orgId, s.boss, "fleet_manager", [groupId]);
    const driver = await join(s, orgId, manager.auth, "driver", [groupId]);
    const forbidden = "403 role_not_allowed";

    expect(await errorCode(s.app.step.createOrgInvite(admin.auth, orgId, { role: "admin" }))).toBe(forbidden);
    expect(await errorCode(s.app.step.createOrgInvite(admin.auth, orgId, { role: "owner" }))).toBe(forbidden);
    expect(await errorCode(s.app.step.createOrgInvite(manager.auth, orgId, { role: "supervisor" }))).toBe(
      forbidden,
    );
    expect(
      await errorCode(
        s.app.step.createOrgInvite(manager.auth, orgId, { role: "driver", groupIds: [other.groupId] }),
      ),
    ).toBe(forbidden);
    expect(await errorCode(s.app.step.createOrgInvite(driver.auth, orgId, { role: "viewer" }))).toBe(
      forbidden,
    );
    expect(await errorCode(s.app.api.listOrgMembers(driver.auth, orgId))).toBe(forbidden);
    // A manager cannot promote a driver past themselves, nor touch an admin.
    expect(
      await errorCode(
        s.app.api.updateOrgMember(manager.auth, orgId, driver.memberId, { role: "fleet_manager" }),
      ),
    ).toBe(forbidden);
    expect(await errorCode(s.app.api.removeOrgMember(manager.auth, orgId, admin.memberId))).toBe(forbidden);
    // An admin can move a driver, not make an admin.
    expect(
      (await s.app.api.updateOrgMember(admin.auth, orgId, driver.memberId, { role: "supervisor" })).role,
    ).toBe("supervisor");
    expect(
      await errorCode(s.app.api.updateOrgMember(admin.auth, orgId, manager.memberId, { role: "admin" })),
    ).toBe(forbidden);
    // Workshop roles stay out of fleets and the other way round; unknown groups are refused.
    expect(
      await errorCode(
        s.app.step.createOrgInvite(s.boss, orgId, { role: "driver", groupIds: [crypto.randomUUID()] }),
      ),
    ).toBe("400 unknown_group");
    const shop = await s.app.api.createOrg(s.boss, { kind: "workshop", name: "Tsakhilgaan Service" });
    expect(await errorCode(s.app.step.createOrgInvite(s.boss, shop.orgId, { role: "driver" }))).toBe(
      "400 role_not_in_org_kind",
    );
    expect(await errorCode(s.app.step.addOrgDevice(s.boss, shop.orgId, { deviceId: DEVICE }))).toBe(
      "400 not_a_fleet",
    );
  });

  it("leaves drivers and viewers in no group to the owner and admins, not to fleet managers", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const admin = await join(s, orgId, s.boss, "admin");
    const manager = await join(s, orgId, s.boss, "fleet_manager", [groupId]);
    const other = await join(s, orgId, s.boss, "fleet_manager", [groupId]);
    const loose = await join(s, orgId, s.boss, "driver");
    const grouped = await join(s, orgId, manager.auth, "driver", [groupId]);
    const forbidden = "403 role_not_allowed";

    // A manager neither sees, changes nor removes a driver in no group.
    const seen = (await s.app.api.listOrgMembers(manager.auth, orgId)).map((m) => m.memberId);
    expect(seen).toContain(grouped.memberId);
    expect(seen).not.toContain(loose.memberId);
    expect(
      await errorCode(s.app.api.updateOrgMember(manager.auth, orgId, loose.memberId, { role: "viewer" })),
    ).toBe(forbidden);
    expect(
      await errorCode(
        s.app.api.updateOrgMember(manager.auth, orgId, loose.memberId, { groupIds: [groupId] }),
      ),
    ).toBe(forbidden);
    expect(await errorCode(s.app.api.removeOrgMember(other.auth, orgId, loose.memberId))).toBe(forbidden);
    // Nor invites someone into no group, or takes a driver out of every group.
    expect(await errorCode(s.app.step.createOrgInvite(manager.auth, orgId, { role: "driver" }))).toBe(
      forbidden,
    );
    expect(
      await errorCode(s.app.api.updateOrgMember(manager.auth, orgId, grouped.memberId, { groupIds: [] })),
    ).toBe(forbidden);
    // Inviting into their own group still works, and so does managing that driver.
    expect(
      (await s.app.step.createOrgInvite(manager.auth, orgId, { role: "viewer", groupIds: [groupId] })).role,
    ).toBe("viewer");
    expect(
      (await s.app.api.updateOrgMember(manager.auth, orgId, grouped.memberId, { role: "viewer" })).role,
    ).toBe("viewer");

    // The admin and the owner do manage the driver in no group.
    expect(
      (await s.app.api.updateOrgMember(admin.auth, orgId, loose.memberId, { groupIds: [groupId] })).groupIds,
    ).toEqual([groupId]);
    await s.app.api.updateOrgMember(s.boss, orgId, loose.memberId, { groupIds: [] });
    await s.app.api.removeOrgMember(s.boss, orgId, loose.memberId);
    expect((await s.app.api.listOrgMembers(s.boss, orgId)).map((m) => m.memberId)).not.toContain(
      loose.memberId,
    );
  });

  it("stops a member who leaves or is removed at once; a class key leaves the car with its last member", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    const viewer = await join(s, orgId, s.boss, "viewer", [groupId]);
    await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: driver.memberId, allowed: true });
    const keys = await fleetKeys(s, orgId);
    expect(activeKids(s).map((k) => k.user_id)).toEqual([s.boss.userId, keys.base, keys.engine]);

    // The engine key's only member goes: that key is revoked on the car; the viewer keeps the base key.
    await s.app.api.removeOrgMember(s.boss, orgId, driver.memberId);
    expect(activeKids(s)).toEqual([
      { user_id: s.boss.userId, role: "owner" },
      { user_id: keys.base, role: "viewer" },
    ]);
    expect(lastTable(s).payload.kids).toContainEqual(
      expect.objectContaining({ user_id: keys.engine, revoked: true }),
    );
    // The server refuses the removed member at once, whichever key their commands would use.
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
    expect(memberSubject(driver.memberId)).not.toBe(keys.base);
    expect((await s.app.api.getOrgDevice(s.boss, orgId, DEVICE)).engineMemberIds).toEqual([]);

    await s.app.api.removeOrgMember(viewer.auth, orgId, viewer.memberId);
    expect(await s.app.api.listOrgs(viewer.auth)).toEqual([]);
    const me = await s.app.api.getOrg(s.boss, orgId);
    expect(await errorCode(s.app.api.removeOrgMember(s.boss, orgId, me.memberId))).toBe("409 last_owner");

    const events = (await s.app.api.orgAudit(s.boss, orgId)).map((e) => e.event);
    expect(events).toEqual(
      expect.arrayContaining(["member_removed", "member_left", "engine_changed", "device_added"]),
    );
  });

  it("holds at most two of the car's key slots however big the fleet is", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const family = await s.user();
    const invite = await s.app.step.createAccessInvite(s.boss, DEVICE, { role: "driver" });
    await s.app.api.acceptAccessInvite(family, { token: invite.token });
    const drivers = [];
    for (let i = 0; i < 2 * MAX_KEY_SLOTS; i++) {
      drivers.push(await join(s, orgId, s.boss, "driver", [groupId]));
    }
    for (const d of drivers.slice(0, 3)) {
      await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: d.memberId, allowed: true });
    }
    // Owner, the family share, the fleet's base key and its engine key.
    expect(activeKids(s)).toHaveLength(4);
    for (const d of [drivers[0]!, drivers.at(-1)!]) {
      s.app.clock.advance(10 * 60_000); // past the car's command rate limit
      expect((await command(s, d.auth, "LOCK")).status).toBe("sent");
    }
  });

  it("gives members no_key_slot when their class key does not fit next to the family shares", async () => {
    const s = await setup();
    const family = [];
    for (let i = 0; i < DEFAULT_ACCESS_POLICY.maxSharesPerDevice; i++) {
      s.app.clock.advance(1);
      const who = await s.user();
      const invite = await s.app.step.createAccessInvite(s.boss, DEVICE, { role: "viewer" });
      family.push((await s.app.api.acceptAccessInvite(who, { token: invite.token })).grantId);
    }
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    await join(s, orgId, s.boss, "viewer", [groupId]);
    // Five family shares and the fleet's base key fill the six slots.
    expect((await command(s, driver.auth, "LOCK")).status).toBe("sent");
    await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: driver.memberId, allowed: true });
    // The engine key does not fit: the driver (now on that key) gets no_key_slot.
    s.app.clock.advance(10 * 60_000);
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("409 no_key_slot");
    expect(await s.app.api.getOrgDevice(driver.auth, orgId, DEVICE)).toMatchObject({
      keySlot: false,
      commands: [],
    });
    expect(await errorCode(s.app.step.createAccessInvite(s.boss, DEVICE, { role: "viewer" }))).toBe(
      "409 too_many_shares",
    );
    // A family share ends: the engine key fits.
    await s.app.api.endAccessGrant(s.boss, DEVICE, family[0]!);
    expect((await command(s, driver.auth, "ENGINE_START")).status).toBe("sent");
  });

  it("stops counting when the car leaves the fleet, changes hands or the fleet closes", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    expect((await command(s, driver.auth, "LOCK")).status).toBe("sent");

    await s.app.api.removeOrgDevice(s.boss, orgId, DEVICE);
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
    expect(activeKids(s)).toEqual([{ user_id: s.boss.userId, role: "owner" }]);

    await s.app.step.addOrgDevice(s.boss, orgId, { deviceId: DEVICE, groupId });
    expect(await errorCode(s.app.step.addOrgDevice(s.boss, orgId, { deviceId: DEVICE, groupId }))).toBe(
      "409 already_in_fleet",
    );
    s.app.clock.advance(10 * 60_000); // past the per-key command rate limit
    expect((await command(s, driver.auth, "LOCK")).status).toBe("sent");
    await s.app.api.closeOrg(s.boss, orgId);
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
    expect(await errorCode(s.app.api.getOrg(s.boss, orgId))).toBe("404 not_found");
    expect(await s.app.api.listOrgs(driver.auth)).toEqual([]);
  });

  it("lets only owners and admins add cars, and only cars they own", async () => {
    const s = await setup();
    const org = await s.app.api.createOrg(s.boss, { kind: "fleet", name: "Hurdan Delivery" });
    const admin = await join(s, org.orgId, s.boss, "admin");
    expect(await errorCode(s.app.step.addOrgDevice(admin.auth, org.orgId, { deviceId: DEVICE }))).toBe(
      "404 not_found",
    );
    const added = await s.app.step.addOrgDevice(s.boss, org.orgId, { deviceId: DEVICE });
    expect(added).toMatchObject({ groupId: null, commands: [] });
    const other = await s.app.api.createOrg(s.boss, { kind: "fleet", name: "Second" });
    expect(await errorCode(s.app.step.addOrgDevice(s.boss, other.orgId, { deviceId: DEVICE }))).toBe(
      "409 already_in_fleet",
    );
  });

  it("closes a fleet whose only owner deleted their account", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    const exported = await s.app.step.exportData(driver.auth);
    expect(exported.organizations).toEqual([
      expect.objectContaining({ orgId, kind: "fleet", role: "driver" }),
    ]);
    await s.app.step.deleteAccount(s.boss, { confirm: "DELETE" });
    expect(await s.app.api.listOrgs(driver.auth)).toEqual([]);
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
  });

  it("is off with ORGS_ENABLED=0", async () => {
    const s = await setup({ ORGS_ENABLED: "0" });
    expect(await errorCode(s.app.api.createOrg(s.boss, { kind: "fleet", name: "X" }))).toBe("404 not_found");
    expect(await s.app.api.listOrgs(s.boss)).toEqual([]);
  });
});

/** A second owner of the fleet (as an ownership transfer or a direct database change would make one). */
async function coOwnerOf(s: Setup, orgId: string): Promise<AuthContext> {
  const coOwner = await s.user();
  const invite = await s.app.step.createOrgInvite(s.boss, orgId, { role: "admin" });
  const joined = await s.app.api.acceptOrgInvite(coOwner, { token: invite.token });
  await s.app.repos.orgs.updateMember(joined.memberId, "owner", []);
  return coOwner;
}

describe("a fleet after the security review (area 4)", () => {
  it("an invite holds only while its creator may still hand it out; removing or demoting them cancels it", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const manager = await join(s, orgId, s.boss, "fleet_manager", [groupId]);
    const kept = await s.app.step.createOrgInvite(manager.auth, orgId, {
      role: "driver",
      groupIds: [groupId],
    });
    const other = await s.app.api.createOrgGroup(s.boss, orgId, { name: "Erdenet" });

    // Moving the manager to another group: the invite for the old group is cancelled at once.
    await s.app.api.updateOrgMember(s.boss, orgId, manager.memberId, { groupIds: [other.groupId] });
    expect((await s.app.api.listOrgInvites(s.boss, orgId)).map((i) => i.inviteId)).not.toContain(
      kept.inviteId,
    );
    expect(await errorCode(s.app.api.acceptOrgInvite(await s.user(), { token: kept.token }))).toBe(
      "404 not_found",
    );
    const audit = await s.app.api.orgAudit(s.boss, orgId);
    expect(audit).toContainEqual(
      expect.objectContaining({
        event: "member_invite_cancelled",
        detail: `invite=${kept.inviteId};reason=creator_changed`,
      }),
    );

    // Removed: every open invite they made is cancelled.
    const later = await s.app.step.createOrgInvite(manager.auth, orgId, {
      role: "viewer",
      groupIds: [other.groupId],
    });
    await s.app.api.removeOrgMember(s.boss, orgId, manager.memberId);
    expect(await errorCode(s.app.api.acceptOrgInvite(await s.user(), { token: later.token }))).toBe(
      "404 not_found",
    );
  });

  it("refuses at accept an invite whose creator lost the right, even if it was not cancelled", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const admin = await join(s, orgId, s.boss, "admin");
    const invite = await s.app.step.createOrgInvite(admin.auth, orgId, {
      role: "driver",
      groupIds: [groupId],
    });
    // The store-level change (no service hook ran): the admin is now a viewer.
    await s.app.repos.orgs.updateMember(admin.memberId, "viewer", []);
    expect(await errorCode(s.app.api.acceptOrgInvite(await s.user(), { token: invite.token }))).toBe(
      "404 not_found",
    );
  });

  it("clears a member's engine switches on any role change", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: driver.memberId, allowed: true });
    expect(activeKids(s)).toContainEqual({ user_id: (await fleetKeys(s, orgId)).engine, role: "owner" });

    await s.app.api.updateOrgMember(s.boss, orgId, driver.memberId, { role: "fleet_manager" });
    expect((await s.app.api.getOrgDevice(s.boss, orgId, DEVICE)).engineMemberIds).toEqual([]);
    const keys = await fleetKeys(s, orgId);
    expect(activeKids(s)).toEqual([
      { user_id: s.boss.userId, role: "owner" },
      { user_id: keys.base, role: "driver" },
    ]);
    expect(await errorCode(command(s, driver.auth, "ENGINE_START"))).toBe("403 role_not_allowed");
    // Back to driver: still off until the car's owner turns it on again.
    await s.app.api.updateOrgMember(s.boss, orgId, driver.memberId, { role: "driver" });
    expect(await errorCode(command(s, driver.auth, "ENGINE_START"))).toBe("403 role_not_allowed");
    // Only a group change keeps the switch.
    await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: driver.memberId, allowed: true });
    await s.app.api.updateOrgMember(s.boss, orgId, driver.memberId, { groupIds: [groupId] });
    expect((await s.app.api.getOrgDevice(s.boss, orgId, DEVICE)).engineMemberIds).toEqual([driver.memberId]);
  });

  it("shows the car owner the fleet, its key holders and engine switches; the owner takes the car out", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    const viewer = await join(s, orgId, s.boss, "viewer", [groupId]);
    await join(s, orgId, s.boss, "mechanic", [groupId]);
    await s.app.step.setOrgEngine(s.boss, orgId, DEVICE, { memberId: driver.memberId, allowed: true });

    const [link, ...rest] = await s.app.api.listDeviceOrgs(s.boss, DEVICE);
    expect(rest).toEqual([]);
    expect(link).toMatchObject({ orgId, orgName: "Hurdan Delivery", groupId, groupName: "Darkhan" });
    expect(link?.yourRole).toBe("owner");
    expect(link?.keyHolders).toEqual([
      expect.objectContaining({
        memberId: driver.memberId,
        role: "driver",
        engineAllowed: true,
        engineEligible: true,
        keySlot: true,
        commands: expect.arrayContaining(["LOCK", "ENGINE_START"]),
      }),
      expect.objectContaining({
        memberId: viewer.memberId,
        role: "viewer",
        engineAllowed: false,
        engineEligible: false,
        commands: ["STATUS", "LOCATE"],
      }),
    ]);
    // Nobody else sees it.
    expect(await errorCode(s.app.api.listDeviceOrgs(driver.auth, DEVICE))).toBe("404 not_found");

    await s.app.api.removeDeviceFromOrg(s.boss, DEVICE, orgId);
    expect(await s.app.api.listDeviceOrgs(s.boss, DEVICE)).toEqual([]);
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
    expect(activeKids(s)).toEqual([{ user_id: s.boss.userId, role: "owner" }]);
  });

  it("takes a car out of the fleet when its owner is no longer an owner or admin of it", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    expect((await command(s, driver.auth, "LOCK")).status).toBe("sent");
    const coOwner = await coOwnerOf(s, orgId);

    // Another owner of the fleet demotes the car's owner: the car leaves, its keys go (fail-safe).
    const me = await s.app.api.getOrg(s.boss, orgId);
    await s.app.api.updateOrgMember(coOwner, orgId, me.memberId, { role: "viewer" });
    expect(await errorCode(command(s, driver.auth, "LOCK"))).toBe("404 not_found");
    expect(await s.app.api.listDeviceOrgs(s.boss, DEVICE)).toEqual([]);
    expect(activeKids(s)).toEqual([{ user_id: s.boss.userId, role: "owner" }]);
    expect(await s.app.api.orgAudit(coOwner, orgId)).toContainEqual(
      expect.objectContaining({ event: "device_ended", deviceId: DEVICE, detail: "reason=owner_not_admin" }),
    );
  });

  it("ends the fleet link when the car owner leaves the fleet", async () => {
    const s = await setup();
    const { orgId } = await fleet(s);
    const coOwner = await coOwnerOf(s, orgId);
    const me = await s.app.api.getOrg(s.boss, orgId);
    await s.app.api.removeOrgMember(s.boss, orgId, me.memberId);
    expect(await s.app.api.listOrgDevices(coOwner, orgId)).toEqual([]);
  });

  it("ends the car's fleet and workshop links and unused codes when its ownership period ends", async () => {
    const s = await setup();
    const { orgId } = await fleet(s);
    const code = await s.app.step.createServiceToken(s.boss, DEVICE, {});
    await s.app.step.unbindDevice(s.boss, DEVICE);
    const audit = await s.app.repos.orgAudit.listForDevice(DEVICE, 20);
    expect(audit).toContainEqual(
      expect.objectContaining({ event: "device_ended", orgId, detail: "reason=owner_changed" }),
    );
    expect(audit).toContainEqual(
      expect.objectContaining({
        event: "service_token_cancelled",
        detail: `token=${code.tokenId};reason=owner_changed`,
      }),
    );
    expect(await s.app.repos.orgs.listOpenLinksForDevice(DEVICE)).toEqual([]);
  });
});

describe("fleet policy (owner's decisions, SECURITY-REVIEW area 4)", () => {
  it("the owner hands the organization to an admin with a step-up; the old owner becomes admin", async () => {
    const s = await setup();
    const { orgId, groupId } = await fleet(s);
    const admin = await join(s, orgId, s.boss, "admin");
    const driver = await join(s, orgId, s.boss, "driver", [groupId]);
    // The old owner's invite for an admin: an admin cannot hand that out, so it goes with the transfer.
    const adminInvite = await s.app.step.createOrgInvite(s.boss, orgId, { role: "admin" });
    const driverInvite = await s.app.step.createOrgInvite(s.boss, orgId, {
      role: "driver",
      groupIds: [groupId],
    });

    expect(await errorCode(s.app.api.transferOrg(s.boss, orgId, { memberId: admin.memberId }))).toBe(
      "403 step_up_required",
    );
    expect(await errorCode(s.app.step.transferOrg(s.boss, orgId, driver.memberId))).toBe("400 not_an_admin");
    expect(await errorCode(s.app.step.transferOrg(admin.auth, orgId, admin.memberId))).toBe(
      "403 role_not_allowed",
    );
    const after = await s.app.step.transferOrg(s.boss, orgId, admin.memberId);
    expect(after.role).toBe("admin");
    expect((await s.app.api.getOrg(admin.auth, orgId)).role).toBe("owner");
    // The car stays in the fleet: its owner is still an admin there.
    expect((await s.app.api.listDeviceOrgs(s.boss, DEVICE)).map((o) => o.yourRole)).toEqual(["admin"]);
    expect(await errorCode(s.app.api.closeOrg(s.boss, orgId))).toBe("403 role_not_allowed");
    expect(await errorCode(s.app.api.acceptOrgInvite(await s.user(), { token: adminInvite.token }))).toBe(
      "404 not_found",
    );
    await s.app.api.acceptOrgInvite(await s.user(), { token: driverInvite.token });
    expect(await s.app.api.orgAudit(admin.auth, orgId)).toContainEqual(
      expect.objectContaining({ event: "ownership_transferred", memberId: admin.memberId, role: "owner" }),
    );
    // The new owner can close it.
    await s.app.api.closeOrg(admin.auth, orgId);
  });

  it("member invites last 24 hours, like family invites", async () => {
    expect(DEFAULT_ORG_POLICY.inviteTtlMs).toBe(DAY);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        SERVER_SECRET: TEST_SECRET,
        ORGS_INVITE_TTL_SECONDS: String(8 * 86_400),
      }),
    ).toThrow(/ORGS_INVITE_TTL_SECONDS/);
    const s = await setup();
    const { orgId } = await fleet(s);
    const invite = await s.app.step.createOrgInvite(s.boss, orgId, { role: "admin" });
    expect(invite.expiresAt - invite.createdAt).toBe(DAY);
    s.app.clock.advance(DAY);
    expect(await errorCode(s.app.api.acceptOrgInvite(await s.user(), { token: invite.token }))).toBe(
      "404 not_found",
    );
  });
});

describe("a workshop", () => {
  it("sees a customer's car only through the owner's code, for a while, read-only and without its position", async () => {
    const s = await setup();
    const mechanicOwner = await s.user();
    const shop = await s.app.api.createOrg(mechanicOwner, { kind: "workshop", name: "Tsakhilgaan Service" });
    const mechanic = await join(s, shop.orgId, mechanicOwner, "mechanic");
    const device = await s.app.repos.devices.get(DEVICE);
    await s.app.repos.telemetry.append({
      deviceId: DEVICE,
      bindingId: device?.binding?.id ?? "",
      ts: s.app.clock.now(),
      receivedAt: s.app.clock.now(),
      powerState: "STANDBY",
      batteryMv: 11900,
      ignition: false,
      latE7: 479_000_000,
      lonE7: 1_069_000_000,
      speedKmh: 0,
      dtcs: ["P0300"],
      motion: false,
      coolantC: 20,
    });

    const code = await s.app.step.createServiceToken(s.boss, DEVICE, { durationHours: 48 });
    expect(code.durationHours).toBe(48);
    expect(await errorCode(s.app.step.createServiceToken(s.boss, DEVICE, { durationHours: 24 * 8 }))).toBe(
      "400 duration_too_long",
    );
    expect(
      await errorCode(s.app.api.redeemServiceToken(mechanic.auth, shop.orgId, { token: "svc_nope" })),
    ).toBe("404 not_found");
    const car = await s.app.api.redeemServiceToken(mechanic.auth, shop.orgId, { token: code.token });
    expect(car).toMatchObject({
      kind: "service",
      deviceId: DEVICE,
      commands: [],
      expiresAt: s.app.clock.now() + 48 * HOUR,
    });
    expect(car.latest).toMatchObject({ dtcs: ["P0300"], batteryMv: 11900 });
    expect(car.latest).not.toHaveProperty("latE7");
    expect(
      await errorCode(s.app.api.redeemServiceToken(mechanic.auth, shop.orgId, { token: code.token })),
    ).toBe("404 not_found");
    expect(await errorCode(command(s, mechanic.auth, "STATUS"))).toBe("404 not_found");
    expect((await s.app.api.listServiceAccess(s.boss, DEVICE)).links).toEqual([
      expect.objectContaining({ orgId: shop.orgId, orgName: "Tsakhilgaan Service" }),
    ]);
    expect(await errorCode(s.app.api.listServiceAccess(mechanic.auth, DEVICE))).toBe("404 not_found");

    // It ends by itself.
    s.app.clock.advance(48 * HOUR + 1);
    expect(await errorCode(s.app.api.getOrgDevice(mechanic.auth, shop.orgId, DEVICE))).toBe("404 not_found");
    expect(await s.app.services.orgs.expireDue()).toBe(1);

    // The owner can end a look early, or cancel a code nobody used.
    const again = await s.app.step.createServiceToken(s.boss, DEVICE, {});
    expect(again.durationHours).toBe(24);
    await s.app.api.redeemServiceToken(mechanicOwner, shop.orgId, { token: again.token });
    const link = (await s.app.api.listServiceAccess(s.boss, DEVICE)).links[0];
    await s.app.api.endServiceAccess(s.boss, DEVICE, link?.linkId ?? "");
    expect(await s.app.api.listOrgDevices(mechanic.auth, shop.orgId)).toEqual([]);
    const unused = await s.app.step.createServiceToken(s.boss, DEVICE, {});
    await s.app.api.endServiceAccess(s.boss, DEVICE, unused.tokenId);
    expect(
      await errorCode(s.app.api.redeemServiceToken(mechanic.auth, shop.orgId, { token: unused.token })),
    ).toBe("404 not_found");
    const events = (await s.app.api.orgAudit(mechanicOwner, shop.orgId)).map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(["service_started", "service_expired", "service_ended"]));
  });
});

// --- store contract: in-memory and PostgreSQL ------------------------------------------------------------

const T0 = Date.UTC(2026, 11, 21, 8, 0, 0);
const uuid = () => crypto.randomUUID();
const hex64 = () =>
  [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
const deviceId = () =>
  `OBDA${Math.floor(Math.random() * 1e10)
    .toString()
    .padStart(10, "0")}`;

function storeContract(
  name: string,
  make: () => Promise<{ store: OrgStore; audit: OrgAuditStore; users: () => Promise<string> }>,
) {
  describe(`organization store: ${name}`, () => {
    it("keeps members, invites, groups, car links and service codes with their one-open rules", async () => {
      const { store, audit, users } = await make();
      const [boss, driver] = [await users(), await users()];
      const orgId = uuid();
      const owner: OrgMemberRecord = {
        id: uuid(),
        orgId,
        userId: boss,
        role: "owner",
        groupIds: [],
        label: null,
        createdAt: T0,
        endedAt: null,
        endReason: null,
        inviteId: null,
      };
      await store.createOrg(
        { id: orgId, kind: "fleet", name: "Fleet", createdBy: boss, createdAt: T0, closedAt: null },
        owner,
      );
      expect(await store.getOrg(orgId)).toMatchObject({ kind: "fleet", name: "Fleet", closedAt: null });
      expect(await store.listOpenMembershipsForUser(boss)).toEqual([owner]);

      const group = { id: uuid(), orgId, name: "North", createdAt: T0, deletedAt: null };
      await store.putGroup(group);
      expect(await store.listGroups(orgId)).toEqual([group]);

      const invite: OrgMemberInviteRecord = {
        id: uuid(),
        orgId,
        createdBy: boss,
        tokenHash: hex64(),
        role: "driver",
        groupIds: [group.id],
        label: "Bat",
        createdAt: T0,
        expiresAt: T0 + DAY,
        acceptedAt: null,
        acceptedBy: null,
        cancelledAt: null,
      };
      await store.putMemberInvite(invite);
      expect(await store.getMemberInviteByTokenHash(invite.tokenHash)).toEqual(invite);
      const member: OrgMemberRecord = {
        ...owner,
        id: uuid(),
        userId: driver,
        role: "driver",
        groupIds: [group.id],
        label: "Bat",
        createdAt: T0 + 1,
        inviteId: invite.id,
      };
      expect(await store.acceptMemberInvite(invite.id, member)).toBe(true);
      expect(await store.acceptMemberInvite(invite.id, { ...member, id: uuid() })).toBe(false);
      const second = { ...invite, id: uuid(), tokenHash: hex64(), createdAt: T0 + 1 };
      await store.putMemberInvite(second);
      expect(await store.acceptMemberInvite(second.id, { ...member, id: uuid() })).toBe(false);
      expect(await store.cancelMemberInvite(second.id, T0 + 2)).toBe(true);
      expect((await store.listMemberInvites(orgId)).map((i) => i.id)).toEqual([second.id, invite.id]);
      expect(await store.updateMember(member.id, "viewer", [])).toBe(true);
      expect(await store.getMember(member.id)).toMatchObject({ role: "viewer", groupIds: [] });

      const dev = deviceId();
      const bindingId = uuid();
      const link: OrgDeviceLinkRecord = {
        id: uuid(),
        orgId,
        kind: "fleet",
        deviceId: dev,
        bindingId,
        ownerUserId: boss,
        groupId: group.id,
        engineMemberIds: [],
        createdBy: boss,
        createdAt: T0,
        expiresAt: null,
        endedAt: null,
        endReason: null,
      };
      expect(await store.addDeviceLink(link)).toBe(true);
      expect(await store.addDeviceLink({ ...link, id: uuid() })).toBe(false);
      expect(await store.updateDeviceLink(link.id, null, [member.id])).toBe(true);
      expect(await store.listOpenLinksForDevice(dev)).toEqual([
        { ...link, groupId: null, engineMemberIds: [member.id] },
      ]);

      // A second organization (a workshop) gets a service link to the same car through a code.
      const shopId = uuid();
      await store.createOrg(
        { id: shopId, kind: "workshop", name: "Shop", createdBy: driver, createdAt: T0, closedAt: null },
        { ...owner, id: uuid(), orgId: shopId, userId: driver },
      );
      const token: ServiceTokenRecord = {
        id: uuid(),
        deviceId: dev,
        bindingId,
        ownerUserId: boss,
        tokenHash: hex64(),
        linkTtlMs: DAY,
        createdAt: T0,
        expiresAt: T0 + DAY,
        redeemedAt: null,
        redeemedByOrg: null,
        cancelledAt: null,
      };
      await store.putServiceToken(token);
      expect(await store.getServiceTokenByHash(token.tokenHash)).toEqual(token);
      const service: OrgDeviceLinkRecord = {
        ...link,
        id: uuid(),
        orgId: shopId,
        kind: "service",
        groupId: null,
        engineMemberIds: [],
        createdAt: T0 + 5,
        expiresAt: T0 + 5 + DAY,
      };
      expect(await store.redeemServiceToken(token.id, service)).toBe(true);
      expect(await store.redeemServiceToken(token.id, { ...service, id: uuid() })).toBe(false);
      expect(await store.listServiceTokens(dev, bindingId)).toEqual([
        { ...token, redeemedAt: T0 + 5, redeemedByOrg: shopId },
      ]);
      expect(await store.listExpiredLinks(T0 + 5 + DAY, 10)).toEqual([service]);
      expect(await store.endDeviceLink(service.id, T0 + 6, "expired")).toBe(true);
      expect(await store.endDeviceLink(service.id, T0 + 6, "expired")).toBe(false);

      expect(await store.endMember(member.id, T0 + 7, "removed")).toBe(true);
      expect(await store.listOpenMembershipsForUser(driver)).toHaveLength(1);
      expect(await store.deleteGroup(group.id, T0 + 8)).toBe(true);
      expect(await store.listGroups(orgId)).toEqual([]);
      expect(await store.closeOrg(orgId, T0 + 9)).toBe(true);
      expect(await store.closeOrg(orgId, T0 + 9)).toBe(false);

      const entry = {
        id: uuid(),
        at: T0,
        event: "device_added" as const,
        actorUserId: boss,
        sessionId: null,
        orgId,
        memberId: null,
        deviceId: dev,
        bindingId,
        role: null,
        detail: "group=x",
      };
      await audit.append(entry);
      await audit.append({
        ...entry,
        id: uuid(),
        event: "engine_changed",
        memberId: member.id,
        role: "driver",
      });
      expect((await audit.listForOrg(orgId, 10)).map((e) => e.event)).toEqual([
        "engine_changed",
        "device_added",
      ]);
      expect(await audit.listForDevice(dev, 1)).toEqual([
        expect.objectContaining({ event: "engine_changed", memberId: member.id }),
      ]);
    });

    it("re-checks an invite's or code's end and the member limit in the same step as the insert", async () => {
      const { store, users } = await make();
      const [boss, a, b, c] = [await users(), await users(), await users(), await users()];
      const orgId = uuid();
      const owner: OrgMemberRecord = {
        id: uuid(),
        orgId,
        userId: boss,
        role: "owner",
        groupIds: [],
        label: null,
        createdAt: T0,
        endedAt: null,
        endReason: null,
        inviteId: null,
      };
      await store.createOrg(
        { id: orgId, kind: "fleet", name: "Fleet", createdBy: boss, createdAt: T0, closedAt: null },
        owner,
      );
      const invite = (): OrgMemberInviteRecord => ({
        id: uuid(),
        orgId,
        createdBy: boss,
        tokenHash: hex64(),
        role: "driver",
        groupIds: [],
        label: null,
        createdAt: T0,
        expiresAt: T0 + DAY,
        acceptedAt: null,
        acceptedBy: null,
        cancelledAt: null,
      });
      const join = (i: OrgMemberInviteRecord, userId: string, at: number): OrgMemberRecord => ({
        ...owner,
        id: uuid(),
        userId,
        role: "driver",
        createdAt: at,
        inviteId: i.id,
      });
      const late = invite();
      await store.putMemberInvite(late);
      expect(await store.acceptMemberInvite(late.id, join(late, a, T0 + DAY))).toBe(false);
      expect((await store.getMemberInvite(late.id))?.acceptedAt).toBeNull();

      // Two people racing for the last place (limit 2: the owner and one more): one gets it.
      const [i1, i2] = [invite(), invite()];
      await store.putMemberInvite(i1);
      await store.putMemberInvite(i2);
      const results = await Promise.all([
        store.acceptMemberInvite(i1.id, join(i1, b, T0 + 1), 2),
        store.acceptMemberInvite(i2.id, join(i2, c, T0 + 1), 2),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);

      const token: ServiceTokenRecord = {
        id: uuid(),
        deviceId: deviceId(),
        bindingId: uuid(),
        ownerUserId: boss,
        tokenHash: hex64(),
        linkTtlMs: DAY,
        createdAt: T0,
        expiresAt: T0 + HOUR,
        redeemedAt: null,
        redeemedByOrg: null,
        cancelledAt: null,
      };
      await store.putServiceToken(token);
      const service: OrgDeviceLinkRecord = {
        id: uuid(),
        orgId,
        kind: "service",
        deviceId: token.deviceId,
        bindingId: token.bindingId,
        ownerUserId: boss,
        groupId: null,
        engineMemberIds: [],
        createdBy: boss,
        createdAt: T0 + HOUR,
        expiresAt: T0 + HOUR + DAY,
        endedAt: null,
        endReason: null,
      };
      expect(await store.redeemServiceToken(token.id, service)).toBe(false);
      expect(await store.redeemServiceToken(token.id, { ...service, createdAt: T0 + HOUR - 1 })).toBe(true);
    });
  });
}

storeContract("memory", async () => ({
  store: new MemoryOrgStore(),
  audit: new MemoryOrgAuditStore(),
  users: async () => uuid(),
}));

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL organization stores", () => {
  let db: SqlTransactionalClient;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: timescaleUrl, max: 4 });
    db = pgTransactional(pool);
    close = () => pool.end();
    await migrate(db);
  });
  afterAll(async () => close?.());

  storeContract("postgres", async () => {
    const core = createPgDataStores(db);
    return {
      store: new PgOrgStore(db),
      audit: new PgOrgAuditStore(db),
      users: async () => {
        const id = uuid();
        await core.users.createIfAbsent({
          id,
          phoneKey: hex64(),
          phoneMasked: "+976****2233",
          createdAt: T0,
        });
        return id;
      },
    };
  });

  it("keeps the organization audit append-only", async () => {
    await expect(db.query("DELETE FROM organization_audit")).rejects.toThrow(/append-only/);
  });
});
