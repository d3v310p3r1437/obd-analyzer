import { generateKeyPairSync } from "node:crypto";
import { base64urlEncode } from "@obda/core";
import {
  COMMAND_CODES,
  type CommandEnvelope,
  KID_TABLE_MAX_ENTRIES,
  type KidTableEnvelope,
  signStepUp,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpOrgTransferPurpose,
  stepUpSharePurpose,
  stepUpSmsKeyRevokePurpose,
} from "@obda/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessAllowsCommand, grantSubject } from "../src/access/access-service.js";
import type { SHARE_ROLES } from "../src/access/roles.js";
import {
  COMMAND_PERMISSION,
  MATRIX,
  PERMISSIONS,
  ROLES,
  kidRoleForShare,
  roleAllows,
} from "../src/access/roles.js";
import { LocalDevCommandSigner } from "../src/adapters/command-signer.js";
import { MemoryAccessAuditStore, MemoryAccessStore } from "../src/adapters/memory-access.js";
import { MemoryKidSyncAuditStore, MemoryKidSyncStore } from "../src/adapters/memory-kid-sync.js";
import { PgAccessAuditStore, PgAccessStore } from "../src/adapters/postgres/access.js";
import { createPgDataStores } from "../src/adapters/postgres/core.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import { PgStepUpStore } from "../src/adapters/postgres/step-up.js";
import type { AuthContext } from "../src/auth/session-service.js";
import { userKid } from "../src/commands/schema.js";
import { DEFAULT_ACCESS_POLICY, loadConfig } from "../src/config.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import type {
  AccessAuditStore,
  AccessGrantRecord,
  AccessInviteRecord,
  AccessStore,
} from "../src/ports/access.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";
import {
  FakeMqttTransport,
  TEST_SECRET,
  type TestApp,
  createTestApp,
  errorCode,
  freshIp,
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
  owner: AuthContext;
  other: () => Promise<AuthContext>;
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
  const signIn = async () => {
    const u = await login(app, randomPhone());
    return app.api.authenticate(`Bearer ${u.tokens.accessToken}`);
  };
  const owner = await signIn();
  const car = await app.services.vehicles.create(owner.userId, {
    name: "Family car",
    make: "Toyota",
    model: "Prius",
    year: 2015,
  });
  await app.services.devices.register({
    deviceId: DEVICE,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    claimCode: normalizeClaimCode(CODE),
  });
  await app.api.claimDevice(owner, {
    deviceId: DEVICE,
    claimCode: CODE,
    vehicleId: car.id,
    locationConsent: true,
  });
  return { app, transport, owner, other: signIn };
}

/**
 * Owner invites, `who` accepts; returns the grant id. An engine-enabled share waits for the owner's approval:
 * the owner approves it here too unless `approve` is false.
 */
async function share(
  s: Setup,
  who: AuthContext,
  body: Record<string, unknown>,
  approve = true,
): Promise<string> {
  const invite = await s.app.step.createAccessInvite(s.owner, DEVICE, body);
  const shared = await s.app.api.acceptAccessInvite(who, { token: invite.token });
  if (shared.pending && approve) await s.app.step.approveAccessGrant(s.owner, DEVICE, shared.grantId);
  return shared.grantId;
}

let n = 0;
const command = (s: Setup, who: AuthContext, cmd: string, extra: Record<string, unknown> = {}) =>
  s.app.step.createCommand(who, DEVICE, {
    command: cmd,
    idempotencyKey: `access-key-${String(++n).padStart(6, "0")}`,
    ...(cmd === "ENGINE_START" ? { params: { garage_ack: true }, confirm: true } : {}),
    ...(cmd === "UNLOCK" || cmd === "ENGINE_STOP" ? { confirm: true } : {}),
    ...extra,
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

describe("role matrix (docs/specs/access-control.md §3)", () => {
  it("covers every role and gives the owner every car permission", () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...ROLES].sort());
    for (const p of PERMISSIONS) {
      if (p === "kb.manage" || p === "firmware.release") continue;
      expect(roleAllows("owner", p)).toBe(true);
    }
  });

  it("keeps platform staff away from cars: no diagnostics, location or remote commands", () => {
    for (const p of [
      "diagnostics.read",
      "location.read",
      "remote.status",
      "remote.body",
      "remote.engine",
    ] as const) {
      expect(roleAllows("super_admin", p)).toBe(false);
    }
    expect(DEFAULT_ACCESS_POLICY.staffAccess).toBe("none");
  });

  it("maps shares onto the three device key roles", () => {
    expect(kidRoleForShare("viewer", true)).toBe("viewer");
    expect(kidRoleForShare("guest", true)).toBe("driver");
    expect(kidRoleForShare("driver", false)).toBe("driver");
    expect(kidRoleForShare("driver", true)).toBe("owner");
    expect(Object.keys(COMMAND_PERMISSION).sort()).toEqual([...COMMAND_CODES].sort());
  });

  it("lets a share send only what its role allows; engine only with the owner's switch", () => {
    const of = (role: (typeof SHARE_ROLES)[number], engineAllowed: boolean) => ({
      role,
      kidRole: kidRoleForShare(role, engineAllowed),
      keySubject: "g_x",
      engineAllowed,
      locationAllowed: true,
      grant: null,
    });
    const allowed = (role: (typeof SHARE_ROLES)[number], engine: boolean) =>
      COMMAND_CODES.filter((c) => accessAllowsCommand(of(role, engine), c));
    expect(new Set(allowed("viewer", false))).toEqual(new Set(["STATUS", "LOCATE"]));
    expect(new Set(allowed("guest", true))).toEqual(
      new Set(["LOCK", "UNLOCK", "MIRROR_FOLD", "MIRROR_UNFOLD", "STATUS", "LOCATE"]),
    );
    expect(allowed("driver", false)).not.toContain("ENGINE_START");
    expect(allowed("driver", true)).toContain("ENGINE_START");
  });
});

describe("access policy defaults (one place, docs/OWNER-ACTIONS.md)", () => {
  it("has the defaults of the roles research and takes the numbers from the environment", () => {
    const c = loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET });
    expect(c.access).toEqual(DEFAULT_ACCESS_POLICY);
    expect(c.access.maxSharesPerDevice + 1).toBeLessThanOrEqual(KID_TABLE_MAX_ENTRIES);
    const custom = loadConfig({
      NODE_ENV: "test",
      SERVER_SECRET: TEST_SECRET,
      ACCESS_MAX_SHARES_PER_DEVICE: "2",
      ACCESS_GUEST_DEFAULT_TTL_SECONDS: "7200",
      ACCESS_ENGINE_FOR_SHARES: "0",
    });
    expect(custom.access.maxSharesPerDevice).toBe(2);
    expect(custom.access.guestDefaultTtlMs).toBe(2 * HOUR);
    expect(custom.access.engineForShares).toBe(false);
    expect(() =>
      loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET, ACCESS_MAX_SHARES_PER_DEVICE: "7" }),
    ).toThrow();
  });
});

describe("sharing a car (family model)", () => {
  it("a driver share lets the person lock and unlock with their own key, not start the engine", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "driver", label: "Bat" });

    const shared = await s.app.api.listSharedDevices(bat);
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({
      deviceId: DEVICE,
      role: "driver",
      engineAllowed: false,
      expiresAt: null,
    });
    expect(shared[0]?.vehicle).toEqual({ make: "Toyota", model: "Prius", year: 2015 });
    expect(shared[0]?.commands).not.toContain("ENGINE_START");

    expect((await command(s, bat, "LOCK")).status).toBe("sent");
    const env = lastCommand(s);
    expect(env.payload.kid).toBe(userKid(s.app.services.keys, DEVICE, grantSubject(grantId), 1));
    expect(env.payload.kid).not.toBe(userKid(s.app.services.keys, DEVICE, s.owner.userId, 1));
    expect(await errorCode(command(s, bat, "ENGINE_START"))).toBe("403 role_not_allowed");

    // The owner sees the share with their own label; the person cannot see the owner's view.
    const view = await s.app.api.listDeviceAccess(s.owner, DEVICE);
    expect(view.grants).toEqual([expect.objectContaining({ grantId, role: "driver", label: "Bat" })]);
    expect(await errorCode(s.app.api.listDeviceAccess(bat, DEVICE))).toBe("404 not_found");
    expect(await errorCode(s.app.step.createAccessInvite(bat, DEVICE, { role: "viewer" }))).toBe(
      "404 not_found",
    );
    // Owner-only device routes stay owner-only.
    expect(await errorCode(s.app.api.getDevice(bat, DEVICE))).toBe("404 not_found");
  });

  it("gives the person a share is for the device state their remote screen needs, and nobody else", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "viewer" });
    const device = await s.app.repos.devices.get(DEVICE);
    const bindingId = device?.binding?.id ?? "";
    await s.app.repos.telemetry.append({
      deviceId: DEVICE,
      bindingId,
      ts: s.app.clock.now(),
      receivedAt: s.app.clock.now(),
      powerState: "DRIVING",
      batteryMv: 12600,
      ignition: true,
      latE7: 479_000_000,
      lonE7: 1_069_000_000,
      speedKmh: 42,
      dtcs: null,
      motion: true,
      coolantC: 90,
    });
    const detail = await s.app.api.getSharedDevice(bat, DEVICE);
    expect(detail).toMatchObject({
      grantId,
      role: "viewer",
      locationAllowed: false,
      pending: false,
      device: { status: "active", locationConsent: true },
      latest: { ts: s.app.clock.now(), speedKmh: 42, motion: true },
    });
    // A viewer sees the position only when the owner turns it on for them (off by default).
    expect(new Set(detail.commands)).toEqual(new Set(["STATUS"]));
    // Only what the buttons need: no position, battery or fault codes.
    expect(JSON.stringify(detail)).not.toContain("479000000");
    expect(Object.keys(detail.latest ?? {}).sort()).toEqual(["motion", "speedKmh", "ts"]);

    expect(await errorCode(s.app.api.getSharedDevice(s.owner, DEVICE))).toBe("404 not_found");
    expect(await errorCode(s.app.api.getSharedDevice(await s.other(), DEVICE))).toBe("404 not_found");
    expect(await errorCode(s.app.api.getSharedDevice(bat, "bad id!"))).toBe("400 invalid_id");
    await s.app.api.endAccessGrant(s.owner, DEVICE, grantId);
    expect(await errorCode(s.app.api.getSharedDevice(bat, DEVICE))).toBe("404 not_found");
  });

  it("engine start for a driver only when the owner turned it on; never for guests or viewers", async () => {
    const s = await setup();
    const dorj = await s.other();
    await share(s, dorj, { role: "driver", engineAllowed: true });
    expect((await command(s, dorj, "ENGINE_START")).status).toBe("sent");
    for (const role of ["guest", "viewer"]) {
      expect(
        await errorCode(s.app.step.createAccessInvite(s.owner, DEVICE, { role, engineAllowed: true })),
      ).toBe("400 engine_not_for_role");
    }

    const off = await setup({ ACCESS_ENGINE_FOR_SHARES: "0" });
    expect(
      await errorCode(
        off.app.step.createAccessInvite(off.owner, DEVICE, { role: "driver", engineAllowed: true }),
      ),
    ).toBe("400 engine_sharing_disabled");
  });

  it("a shared user cannot use up the owner's limits, and a refused request uses up nobody's", async () => {
    const s = await setup();
    const driver = await s.other();
    await share(s, driver, { role: "driver" });
    const second = await s.other();
    await share(s, second, { role: "driver" });
    // 6 commands per device per minute: one driver alone gets 4 of them (its own bucket) ...
    for (let i = 0; i < 4; i++) {
      expect((await command(s, driver, i % 2 ? "STATUS" : "LOCATE")).status).toBe("sent");
      s.app.clock.advance(1_100);
    }
    expect(await errorCode(command(s, driver, "STATUS"))).toBe("429 rate_limited");
    // ... all shared users together 5 ...
    expect((await command(s, second, "STATUS")).status).toBe("sent");
    s.app.clock.advance(1_100);
    expect(await errorCode(command(s, second, "LOCATE"))).toBe("429 rate_limited");
    // ... and the owner always keeps a slot, though the refused requests above came in between.
    expect((await command(s, s.owner, "STATUS")).status).toBe("sent");
    s.app.clock.advance(1_100);
    expect(await errorCode(command(s, s.owner, "LOCATE"))).toBe("429 rate_limited");
    s.app.clock.advance(60_000);
    expect((await command(s, driver, "LOCK")).status).toBe("sent");
  });

  it("a refused request gives back the slots it took from the earlier limits", async () => {
    const s = await setup();
    const driver = await s.other();
    await share(s, driver, { role: "driver" });
    // LOCK refused by the 2 s body gap (device bucket) after the driver's own buckets were hit.
    expect((await command(s, s.owner, "LOCK")).status).toBe("sent");
    for (let i = 0; i < 5; i++) expect(await errorCode(command(s, driver, "LOCK"))).toBe("429 rate_limited");
    s.app.clock.advance(2_000);
    // The five refusals cost the driver nothing: its 3 body commands per minute are all still there.
    for (let i = 0; i < 3; i++) {
      expect((await command(s, driver, i % 2 ? "MIRROR_FOLD" : "LOCK")).status).toBe("sent");
      s.app.clock.advance(2_000);
    }
    expect(await errorCode(command(s, driver, "LOCK"))).toBe("429 rate_limited");
  });

  it("a viewer may ask for status and location only", async () => {
    const s = await setup();
    const ee = await s.other();
    await share(s, ee, { role: "viewer" });
    expect((await command(s, ee, "STATUS")).status).toBe("sent");
    expect(await errorCode(command(s, ee, "LOCK"))).toBe("403 role_not_allowed");
    const audit = await s.app.repos.commandAudit.listForDevice(DEVICE, 10);
    expect(audit.some((e) => e.event === "denied" && e.reason === "role_not_allowed")).toBe(true);
  });

  it("a guest share ends by itself: refused at once, then removed from the device", async () => {
    const s = await setup();
    const guest = await s.other();
    const grantId = await share(s, guest, { role: "guest" });
    const [shared] = await s.app.api.listSharedDevices(guest);
    expect(shared?.expiresAt).toBe(s.app.clock.now() + DEFAULT_ACCESS_POLICY.guestDefaultTtlMs);
    expect(lastTable(s).payload.kids.some((k) => k.user_id === grantSubject(grantId) && !k.revoked)).toBe(
      true,
    );

    expect(
      await errorCode(
        s.app.step.createAccessInvite(s.owner, DEVICE, { role: "guest", durationHours: 24 * 8 }),
      ),
    ).toBe("400 duration_too_long");

    s.app.clock.advance(DAY);
    expect(await errorCode(command(s, guest, "LOCK"))).toBe("404 not_found");
    expect(await s.app.api.listSharedDevices(guest)).toEqual([]);
    expect(await s.app.services.access.expireDue()).toBe(1);
    expect(await s.app.services.access.expireDue()).toBe(0);
    expect(lastTable(s).payload.kids).toContainEqual(
      expect.objectContaining({ user_id: grantSubject(grantId), revoked: true }),
    );
    const audit = await s.app.repos.accessAudit.listForDevice(DEVICE, 10);
    expect(audit[0]).toMatchObject({ event: "grant_expired", grantId, actorUserId: null });
  });

  it("invites are single use and cannot be guessed, used by the owner or used twice by one person", async () => {
    const s = await setup();
    const bat = await s.other();
    const invite = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    expect(invite.token).toMatch(/^inv_[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(s.app.logger.entries)).not.toContain(invite.token);
    expect(await errorCode(s.app.api.acceptAccessInvite(s.owner, { token: invite.token }))).toBe(
      "409 own_device",
    );
    await s.app.api.acceptAccessInvite(bat, { token: invite.token });
    expect(await errorCode(s.app.api.acceptAccessInvite(bat, { token: invite.token }))).toBe("404 not_found");
    const again = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "driver" });
    expect(await errorCode(s.app.api.acceptAccessInvite(bat, { token: again.token }))).toBe(
      "409 already_shared",
    );
    expect(await errorCode(s.app.api.acceptAccessInvite(bat, { token: "inv_" + "A".repeat(43) }))).toBe(
      "404 not_found",
    );

    const late = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    s.app.clock.advance(DAY + 1);
    expect(await errorCode(s.app.api.acceptAccessInvite(await s.other(), { token: late.token }))).toBe(
      "404 not_found",
    );

    // Every try counts against the per-user limit.
    const guesser = await s.other();
    for (let i = 0; i < DEFAULT_ACCESS_POLICY.maxAcceptsPerHour; i++) {
      await errorCode(s.app.api.acceptAccessInvite(guesser, { token: "inv_" + "B".repeat(43) }));
    }
    expect(
      await errorCode(s.app.api.acceptAccessInvite(guesser, { token: "inv_" + "B".repeat(43) })),
    ).toMatch(/^429/);
  });

  it("the owner can cancel an invite before anyone accepts it", async () => {
    const s = await setup();
    const invite = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    expect((await s.app.api.listDeviceAccess(s.owner, DEVICE)).invites).toHaveLength(1);
    await s.app.api.cancelAccessInvite(s.owner, DEVICE, invite.inviteId);
    expect((await s.app.api.listDeviceAccess(s.owner, DEVICE)).invites).toEqual([]);
    expect(await errorCode(s.app.api.acceptAccessInvite(await s.other(), { token: invite.token }))).toBe(
      "404 not_found",
    );
    expect(await errorCode(s.app.api.cancelAccessInvite(s.owner, DEVICE, invite.inviteId))).toBe(
      "404 not_found",
    );
  });

  it("limits shares per device (open invites count) so the device's kid table always has room", async () => {
    const s = await setup({ ACCESS_MAX_SHARES_PER_DEVICE: "2" });
    await share(s, await s.other(), { role: "viewer" });
    await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    expect(await errorCode(s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" }))).toBe(
      "409 too_many_shares",
    );
  });

  it("fits the owner and the most shares the policy allows in one kid table message", async () => {
    const s = await setup({ ACCESS_MAX_SHARES_PER_DEVICE: "6" });
    for (let i = 0; i < 6; i++) {
      s.app.clock.advance(HOUR); // keeps the shares apart in time
      await share(s, await s.other(), { role: "driver", engineAllowed: i % 2 === 0, label: `Person ${i}` });
    }
    const kids = lastTable(s).payload.kids;
    expect(kids).toHaveLength(7);
    expect(kids.every((k) => !k.revoked)).toBe(true);
    expect(kids.filter((k) => k.role === "owner")).toHaveLength(4);
    // Still with the owner's widest key generation and SMS floor and the widest MQTT floor (§9.2).
    const device = await s.app.repos.devices.get(DEVICE);
    const shares = await s.app.services.access.activeShareKeys(device!);
    const widest = s.app.services.kidSync!.desiredEntries(device!, [], shares, [
      { deviceId: DEVICE, subject: s.owner.userId, gen: 0xffff_ffff, ctrFloor: 0xffff_ffff, updatedAt: 0 },
    ]);
    expect(widest).toHaveLength(7);
    // Revoking one keeps its row as revoked: the table still fits.
    const first = (await s.app.api.listDeviceAccess(s.owner, DEVICE)).grants.at(-1);
    await s.app.api.endAccessGrant(s.owner, DEVICE, first?.grantId ?? "");
    expect(lastTable(s).payload.kids.filter((k) => k.revoked)).toHaveLength(1);
  });

  it("revoking or leaving takes the key off the device; sharing again gives a new kid", async () => {
    const s = await setup();
    const bat = await s.other();
    const first = await share(s, bat, { role: "driver" });
    const firstKid = userKid(s.app.services.keys, DEVICE, grantSubject(first), 1);
    expect(lastTable(s).payload.kids.map((k) => k.role)).toEqual(["owner", "driver"]);

    await s.app.api.endAccessGrant(s.owner, DEVICE, first);
    expect(await errorCode(command(s, bat, "LOCK"))).toBe("404 not_found");
    expect(lastTable(s).payload.kids).toContainEqual(
      expect.objectContaining({ kid: firstKid, revoked: true }),
    );

    const second = await share(s, bat, { role: "driver" });
    const kids = lastTable(s).payload.kids;
    expect(kids).toContainEqual(expect.objectContaining({ kid: firstKid, revoked: true }));
    expect(kids).toContainEqual(
      expect.objectContaining({
        kid: userKid(s.app.services.keys, DEVICE, grantSubject(second), 1),
        revoked: false,
      }),
    );

    // The person leaves on their own; a stranger can neither end nor see it.
    expect(await errorCode(s.app.api.endAccessGrant(await s.other(), DEVICE, second))).toBe("404 not_found");
    await s.app.api.endAccessGrant(bat, DEVICE, second);
    expect(await s.app.api.listSharedDevices(bat)).toEqual([]);
    const events = (await s.app.repos.accessAudit.listForDevice(DEVICE, 20)).map((e) => e.event);
    expect(events).toEqual(
      expect.arrayContaining(["invite_created", "invite_accepted", "grant_revoked", "grant_left"]),
    );
  });

  it("a new owner starts with no shares; old invites die with the old ownership period", async () => {
    const s = await setup();
    const bat = await s.other();
    await share(s, bat, { role: "driver" });
    const pending = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    await s.app.step.unbindDevice(s.owner, DEVICE);
    expect(await s.app.api.listSharedDevices(bat)).toEqual([]);
    expect(await errorCode(command(s, bat, "STATUS"))).toBe("404 not_found");
    expect(await errorCode(s.app.api.acceptAccessInvite(await s.other(), { token: pending.token }))).toBe(
      "404 not_found",
    );
    // The table after the unbind has no active row at all.
    expect(lastTable(s).payload.kids.every((k) => k.revoked)).toBe(true);
  });

  it("deleting the account of a person a car was shared with takes their key off the device", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "viewer" });
    const exported = await s.app.services.privacy.exportData(bat.userId);
    expect(exported.sharesReceived).toEqual([
      expect.objectContaining({ grantId, role: "viewer", label: null }),
    ]);
    await s.app.services.privacy.deleteAccount(bat.userId);
    expect((await s.app.api.listDeviceAccess(s.owner, DEVICE)).grants).toEqual([]);
    expect(lastTable(s).payload.kids).toContainEqual(
      expect.objectContaining({ user_id: grantSubject(grantId), revoked: true }),
    );
  });

  it("an invite always needs a proof made for share:<device>:invite, even with STEP_UP_REQUIRED=0", async () => {
    const s = await setup({ STEP_UP_REQUIRED: "0" });
    const sk = stepUpSecretKeyFromSeed(new Uint8Array(48).fill(7));
    const phone = randomPhone();
    const ip = freshIp();
    await s.app.services.otp.requestCode({ phone, ip });
    const signed = await s.app.api.verifyOtp(
      {
        phone,
        code: s.app.sms.lastCodeFor(phone) ?? "",
        stepUpPublicKey: base64urlEncode(stepUpPublicKey(sk)),
      },
      ip,
    );
    const auth = await s.app.api.authenticate(`Bearer ${signed.accessToken}`);
    await s.app.step.unbindDevice(s.owner, DEVICE);
    const car = await s.app.services.vehicles.create(auth.userId, { name: "Mine" });
    await s.app.api.claimDevice(auth, {
      deviceId: DEVICE,
      claimCode: CODE,
      vehicleId: car.id,
      locationConsent: false,
    });

    expect(await errorCode(s.app.api.createAccessInvite(auth, DEVICE, { role: "viewer" }))).toMatch(
      /step_up_required/,
    );
    const sign = async (purpose: string) => {
      const c = await s.app.api.stepUpChallenge(auth, { purpose });
      return `${c.challengeId}.${signStepUp({ challengeId: c.challengeId, nonce: c.nonce, sessionId: auth.sessionId, purpose }, sk)}`;
    };
    // A proof for another kind of share (a workshop code) does not make an invite.
    const forWorkshop = await sign(stepUpSharePurpose(DEVICE, { kind: "workshop" }));
    expect(
      await errorCode(s.app.api.createAccessInvite(auth, DEVICE, { role: "viewer" }, forWorkshop)),
    ).toMatch(/step_up_invalid/);
    const proof = await sign(stepUpSharePurpose(DEVICE, { kind: "invite" }));
    expect((await s.app.api.createAccessInvite(auth, DEVICE, { role: "viewer" }, proof)).role).toBe("viewer");
  });

  it("works without the kid table sync (KID_SYNC=off): the server still checks every share", async () => {
    const s = await setup({ KID_SYNC: "off" });
    const bat = await s.other();
    await share(s, bat, { role: "driver" });
    expect((await command(s, bat, "LOCK")).status).toBe("sent");
  });
});

// --- store contract: in-memory and PostgreSQL ------------------------------------------------------------

const T0 = Date.UTC(2026, 11, 20, 8, 0, 0);
const uuid = () => crypto.randomUUID();
const hex64 = () =>
  [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

describe("sharing after the security review (area 4)", () => {
  it("ending the ownership period ends its shares (owner_changed) and invites; the export skips old shares", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "driver" });
    const pending = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    await s.app.step.unbindDevice(s.owner, DEVICE);
    const ended = await s.app.repos.access.getGrant(grantId);
    expect(ended).toMatchObject({ endReason: "owner_changed" });
    expect(await s.app.repos.access.getInvite(pending.inviteId)).toMatchObject({
      cancelledAt: expect.any(Number),
    });
    const audit = await s.app.repos.accessAudit.listForDevice(DEVICE, 20);
    expect(audit).toContainEqual(
      expect.objectContaining({ event: "grant_ended", grantId, reason: "owner_changed" }),
    );
    expect((await s.app.services.privacy.exportData(bat.userId)).sharesReceived).toEqual([]);
  });

  it("the export leaves out a share whose ownership period ended even if its row is still open", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "viewer" });
    // A row the end hook did not reach (e.g. it failed): the binding check still applies to the export.
    const device = await s.app.repos.devices.get(DEVICE);
    if (device === null || device.binding === null) throw new Error("no device");
    await s.app.repos.devices.compareAndSet(
      { ...device, binding: { ...device.binding, id: crypto.randomUUID() }, version: device.version + 1 },
      device.version,
    );
    expect(await s.app.repos.access.getGrant(grantId)).toMatchObject({ endedAt: null });
    expect((await s.app.services.privacy.exportData(bat.userId)).sharesReceived).toEqual([]);
  });

  it("refuses a second share when two invitees race for the last slot", async () => {
    const s = await setup({ ACCESS_MAX_SHARES_PER_DEVICE: "1" });
    const [a, b] = [await s.other(), await s.other()];
    const invite = await s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" });
    // The second invite cannot even be made while the first is open (invites count).
    expect(await errorCode(s.app.step.createAccessInvite(s.owner, DEVICE, { role: "viewer" }))).toBe(
      "409 too_many_shares",
    );
    await s.app.api.acceptAccessInvite(a, { token: invite.token });
    expect(await errorCode(s.app.api.acceptAccessInvite(b, { token: invite.token }))).toBe("404 not_found");
  });

  it("shows the owner what the people they shared the car with did, and only the owner", async () => {
    const s = await setup();
    const bat = await s.other();
    const grantId = await share(s, bat, { role: "viewer", label: "Bat", locationAllowed: true });
    expect((await command(s, bat, "LOCATE")).status).toBe("sent");
    expect(await errorCode(command(s, bat, "UNLOCK"))).toBe("403 role_not_allowed");
    const feed = await s.app.api.deviceActivity(s.owner, DEVICE);
    const actor = { kind: "share", grantId, role: "viewer", label: "Bat" };
    expect(feed).toContainEqual(
      expect.objectContaining({
        source: "command",
        event: "created",
        command: "LOCATE",
        status: "queued",
        actor,
      }),
    );
    expect(feed).toContainEqual(
      expect.objectContaining({
        source: "command",
        event: "denied",
        command: "UNLOCK",
        reason: "role_not_allowed",
        actor,
      }),
    );
    expect(feed).toContainEqual(
      expect.objectContaining({ source: "access", event: "invite_accepted", actor }),
    );
    expect(feed).toContainEqual(
      expect.objectContaining({ source: "access", event: "invite_created", actor: { kind: "you" } }),
    );
    // Newest first; no account ids or phone numbers of anyone.
    expect(feed.map((e) => e.at)).toEqual([...feed.map((e) => e.at)].sort((x, y) => y - x));
    expect(JSON.stringify(feed)).not.toContain(bat.userId);
    expect(await errorCode(s.app.api.deviceActivity(bat, DEVICE))).toBe("404 not_found");

    // A new owner sees nothing of the old ownership period.
    await s.app.step.unbindDevice(s.owner, DEVICE);
    const car = await s.app.services.vehicles.create(bat.userId, {
      name: "Now mine",
      make: "Toyota",
      model: "Prius",
      year: 2015,
    });
    s.app.clock.advance(1);
    await s.app.api.claimDevice(bat, {
      deviceId: DEVICE,
      claimCode: CODE,
      vehicleId: car.id,
      locationConsent: false,
    });
    expect(await s.app.api.deviceActivity(bat, DEVICE)).toEqual([]);
  });
});

describe("sharing policy (owner's decisions, SECURITY-REVIEW area 4)", () => {
  it("a share sees the car's position only with the owner's switch: on for drivers, off for viewers and guests", async () => {
    const s = await setup();
    const [viewer, guest, driver] = [await s.other(), await s.other(), await s.other()];
    const viewerGrant = await share(s, viewer, { role: "viewer" });
    await share(s, guest, { role: "guest" });
    await share(s, driver, { role: "driver" });
    const grants = (await s.app.api.listDeviceAccess(s.owner, DEVICE)).grants;
    expect(Object.fromEntries(grants.map((g) => [g.role, g.locationAllowed]))).toEqual({
      viewer: false,
      guest: false,
      driver: true,
    });
    expect(await errorCode(command(s, viewer, "LOCATE"))).toBe("403 location_not_allowed");
    expect(await errorCode(command(s, guest, "LOCATE"))).toBe("403 location_not_allowed");
    expect((await command(s, driver, "LOCATE")).status).toBe("sent");
    s.app.clock.advance(10 * 60_000); // past the car's command rate limit
    expect((await command(s, viewer, "STATUS")).status).toBe("sent");
    expect((await s.app.api.listSharedDevices(viewer))[0]?.commands).toEqual(["STATUS"]);

    // Turning it on needs a step-up made for this share; turning it off does not.
    expect(
      await errorCode(s.app.api.setAccessGrantLocation(s.owner, DEVICE, viewerGrant, { allowed: true })),
    ).toBe("403 step_up_required");
    expect(await s.app.step.setAccessGrantLocation(s.owner, DEVICE, viewerGrant, true)).toMatchObject({
      locationAllowed: true,
    });
    s.app.clock.advance(10 * 60_000);
    expect((await command(s, viewer, "LOCATE")).status).toBe("sent");
    await s.app.api.setAccessGrantLocation(s.owner, DEVICE, viewerGrant, { allowed: false });
    s.app.clock.advance(10 * 60_000);
    expect(await errorCode(command(s, viewer, "LOCATE"))).toBe("403 location_not_allowed");
    expect(
      (await s.app.repos.accessAudit.listForDevice(DEVICE, 50)).filter(
        (e) => e.event === "grant_location_changed",
      ),
    ).toEqual([
      expect.objectContaining({ grantId: viewerGrant, reason: "location=off" }),
      expect.objectContaining({ grantId: viewerGrant, reason: "location=on" }),
    ]);
    // Only the owner, only open shares of this car.
    expect(
      await errorCode(s.app.api.setAccessGrantLocation(viewer, DEVICE, viewerGrant, { allowed: false })),
    ).toBe("404 not_found");

    // The owner may choose otherwise when inviting.
    const other = await s.other();
    await share(s, other, { role: "guest", locationAllowed: true });
    s.app.clock.advance(10 * 60_000);
    expect((await command(s, other, "LOCATE")).status).toBe("sent");
  });

  it("hides location fields of command results from a share without the switch", async () => {
    const s = await setup();
    const viewer = await s.other();
    const grantId = await share(s, viewer, { role: "viewer", locationAllowed: true });
    const sent = await command(s, viewer, "LOCATE");
    const env = lastCommand(s);
    await s.app.services.commands.ingestResult(
      DEVICE,
      new TextEncoder().encode(
        JSON.stringify({
          cmd_id: env.payload.cmd_id,
          ctr: env.payload.ctr,
          cmd: "LOCATE",
          status: "OK",
          data: { lat_e7: 479_000_000, lon_e7: 1_069_000_000 },
          v: 1,
        }),
      ),
    );
    const seen = await s.app.api.getCommand(viewer, DEVICE, sent.commandId);
    expect(seen.result).toMatchObject({ latE7: 479_000_000 });
    await s.app.api.setAccessGrantLocation(s.owner, DEVICE, grantId, { allowed: false });
    const after = await s.app.api.getCommand(viewer, DEVICE, sent.commandId);
    expect(after.status).toBe("succeeded");
    expect(after.result).toBeUndefined();
  });

  it("an engine-enabled invite gives nothing until the owner approves who joined", async () => {
    const s = await setup();
    const dorj = await s.other();
    const grantId = await share(s, dorj, { role: "driver", engineAllowed: true, label: "Dorj" }, false);
    const shared = (await s.app.api.listSharedDevices(dorj))[0];
    expect(shared).toMatchObject({ grantId, pending: true, commands: [] });
    expect((await s.app.api.listDeviceAccess(s.owner, DEVICE)).grants).toEqual([
      expect.objectContaining({ grantId, pending: true, engineAllowed: true, label: "Dorj" }),
    ]);
    expect(await errorCode(command(s, dorj, "LOCK"))).toBe("404 not_found");
    expect(lastTable(s).payload.kids.map((k) => k.user_id)).not.toContain(grantSubject(grantId));

    // A proof for another action does not approve it; nobody but the owner can.
    expect(await errorCode(s.app.api.approveAccessGrant(s.owner, DEVICE, grantId))).toBe(
      "403 step_up_required",
    );
    expect(await errorCode(s.app.step.approveAccessGrant(dorj, DEVICE, grantId))).toBe("404 not_found");
    const approved = await s.app.step.approveAccessGrant(s.owner, DEVICE, grantId);
    expect(approved).toMatchObject({ pending: false, engineAllowed: true });
    expect(lastTable(s).payload.kids).toContainEqual(
      expect.objectContaining({ user_id: grantSubject(grantId), role: "owner", revoked: false }),
    );
    expect((await command(s, dorj, "ENGINE_START")).status).toBe("sent");
    expect(await errorCode(s.app.step.approveAccessGrant(s.owner, DEVICE, grantId))).toBe(
      "409 already_approved",
    );
    expect(await s.app.repos.accessAudit.listForDevice(DEVICE, 5)).toContainEqual(
      expect.objectContaining({ event: "grant_approved", grantId, actorUserId: s.owner.userId }),
    );

    // Without engine nothing waits.
    const bat = await s.other();
    await share(s, bat, { role: "driver" }, false);
    expect((await command(s, bat, "LOCK")).status).toBe("sent");
  });
});

function storeContract(
  name: string,
  make: () => Promise<{ store: AccessStore; audit: AccessAuditStore; users: () => Promise<string> }>,
) {
  describe(`access store: ${name}`, () => {
    it("accepts an invite once, keeps one open grant per person and lists, ends and expires grants", async () => {
      const { store, audit, users } = await make();
      const owner = await users();
      const guest = await users();
      const bindingId = uuid();
      const deviceId = `OBDA${Math.floor(Math.random() * 1e10)
        .toString()
        .padStart(10, "0")}`;
      const invite: AccessInviteRecord = {
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        tokenHash: hex64(),
        role: "guest",
        engineAllowed: false,
        label: "Guest",
        grantTtlMs: DAY,
        createdAt: T0,
        expiresAt: T0 + DAY,
        acceptedAt: null,
        acceptedBy: null,
        cancelledAt: null,
        locationAllowed: false,
      };
      await store.putInvite(invite);
      expect(await store.getInviteByTokenHash(invite.tokenHash)).toEqual(invite);
      expect(await store.listInvites(deviceId, bindingId)).toEqual([invite]);
      const grant: AccessGrantRecord = {
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        granteeUserId: guest,
        role: "guest",
        engineAllowed: false,
        label: "Guest",
        createdAt: T0 + 1000,
        expiresAt: T0 + 1000 + DAY,
        endedAt: null,
        endReason: null,
        inviteId: invite.id,
        locationAllowed: false,
        approvedAt: T0 + 1000,
      };
      expect(await store.accept(invite.id, grant)).toBe(true);
      expect(await store.accept(invite.id, { ...grant, id: uuid() })).toBe(false);
      expect(await store.getInvite(invite.id)).toMatchObject({ acceptedAt: T0 + 1000, acceptedBy: guest });
      expect(await store.cancelInvite(invite.id, T0)).toBe(false);

      // A second invite for the same person and period cannot open a second grant.
      const second = {
        ...invite,
        id: uuid(),
        tokenHash: hex64(),
        role: "viewer" as const,
        grantTtlMs: null,
        label: null,
      };
      await store.putInvite(second);
      expect(
        await store.accept(second.id, {
          ...grant,
          id: uuid(),
          inviteId: second.id,
          role: "viewer",
          expiresAt: null,
        }),
      ).toBe(false);
      expect((await store.getInvite(second.id))?.acceptedAt).toBeNull();
      expect(await store.cancelInvite(second.id, T0 + 5)).toBe(true);

      expect(await store.getGrant(grant.id)).toEqual(grant);
      expect(await store.listGrants(deviceId, bindingId)).toEqual([grant]);
      expect((await store.listOpenGrantsForGrantee(guest)).map((g) => g.id)).toContain(grant.id);
      expect((await store.listExpired(T0 + DAY, 1000)).map((g) => g.id)).not.toContain(grant.id);
      expect((await store.listExpired(T0 + 1000 + DAY, 1000)).map((g) => g.id)).toContain(grant.id);
      expect(await store.endGrant(grant.id, T0 + 2000, "expired")).toBe(true);
      expect(await store.endGrant(grant.id, T0 + 3000, "revoked")).toBe(false);
      expect(await store.getGrant(grant.id)).toMatchObject({ endedAt: T0 + 2000, endReason: "expired" });
      expect((await store.listOpenGrantsForGrantee(guest)).map((g) => g.id)).not.toContain(grant.id);

      await audit.append({
        id: uuid(),
        at: T0,
        event: "grant_expired",
        actorUserId: null,
        sessionId: null,
        deviceId,
        bindingId,
        inviteId: invite.id,
        grantId: grant.id,
        granteeUserId: guest,
        role: "guest",
        engineAllowed: false,
        expiresAt: grant.expiresAt,
        reason: null,
      });
      expect(await audit.listForDevice(deviceId, 5)).toEqual([
        expect.objectContaining({ event: "grant_expired", grantId: grant.id }),
      ]);
    });

    it("counts open shares and stores in one step, and refuses an invite past its end", async () => {
      const { store, users } = await make();
      const owner = await users();
      const people = [await users(), await users(), await users()];
      const bindingId = uuid();
      const deviceId = `OBDA${Math.floor(Math.random() * 1e10)
        .toString()
        .padStart(10, "0")}`;
      const invite = (at = T0): AccessInviteRecord => ({
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        tokenHash: hex64(),
        role: "viewer",
        engineAllowed: false,
        label: null,
        grantTtlMs: null,
        createdAt: at,
        expiresAt: at + DAY,
        acceptedAt: null,
        acceptedBy: null,
        cancelledAt: null,
        locationAllowed: false,
      });
      const grantFor = (i: AccessInviteRecord, who: string, at: number): AccessGrantRecord => ({
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        granteeUserId: who,
        role: "viewer",
        engineAllowed: false,
        label: null,
        createdAt: at,
        expiresAt: null,
        endedAt: null,
        endReason: null,
        inviteId: i.id,
        locationAllowed: false,
        approvedAt: at,
      });
      // Two phones racing for the last of two slots: one invite is stored.
      const [a, b, c] = [invite(), invite(), invite()];
      expect(await store.putInvite(a, 2)).toBe(true);
      const raced = await Promise.all([store.putInvite(b, 2), store.putInvite(c, 2)]);
      expect(raced.filter(Boolean)).toHaveLength(1);
      expect((await store.listInvites(deviceId, bindingId)).length).toBe(2);
      const stored = raced[0] ? b : c;

      // Past its end the invite is refused by the store itself.
      expect(await store.accept(a.id, grantFor(a, people[0]!, T0 + DAY))).toBe(false);
      // Two accepts racing for one free share (limit 1): one share.
      const both = await Promise.all([
        store.accept(a.id, grantFor(a, people[0]!, T0 + 1), 1),
        store.accept(stored.id, grantFor(stored, people[1]!, T0 + 1), 1),
      ]);
      expect(both.filter(Boolean)).toHaveLength(1);
      expect((await store.listGrants(deviceId, bindingId)).filter((g) => g.endedAt === null)).toHaveLength(1);
    });

    it("keeps a share waiting for approval and its position switch", async () => {
      const { store, users } = await make();
      const [owner, who] = [await users(), await users()];
      const bindingId = uuid();
      const deviceId = `OBDA${Math.floor(Math.random() * 1e10)
        .toString()
        .padStart(10, "0")}`;
      const invite: AccessInviteRecord = {
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        tokenHash: hex64(),
        role: "driver",
        engineAllowed: true,
        label: null,
        grantTtlMs: null,
        createdAt: T0,
        expiresAt: T0 + DAY,
        acceptedAt: null,
        acceptedBy: null,
        cancelledAt: null,
        locationAllowed: true,
      };
      await store.putInvite(invite);
      expect(await store.getInvite(invite.id)).toEqual(invite);
      const grant: AccessGrantRecord = {
        id: uuid(),
        deviceId,
        bindingId,
        ownerUserId: owner,
        granteeUserId: who,
        role: "driver",
        engineAllowed: true,
        label: null,
        createdAt: T0 + 1,
        expiresAt: null,
        endedAt: null,
        endReason: null,
        inviteId: invite.id,
        locationAllowed: true,
        approvedAt: null,
      };
      expect(await store.accept(invite.id, grant)).toBe(true);
      expect(await store.getGrant(grant.id)).toEqual(grant);
      expect(await store.approveGrant(grant.id, T0 + 2)).toBe(true);
      expect(await store.approveGrant(grant.id, T0 + 3)).toBe(false);
      expect(await store.setLocationAllowed(grant.id, false)).toBe(true);
      expect(await store.getGrant(grant.id)).toMatchObject({ approvedAt: T0 + 2, locationAllowed: false });
      expect(await store.endGrant(grant.id, T0 + 4, "revoked")).toBe(true);
      expect(await store.setLocationAllowed(grant.id, true)).toBe(false);
    });
  });
}

storeContract("memory", async () => ({
  store: new MemoryAccessStore(),
  audit: new MemoryAccessAuditStore(),
  users: async () => uuid(),
}));

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL access stores", () => {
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
      store: new PgAccessStore(db),
      audit: new PgAccessAuditStore(db),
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

  it("keeps the access audit append-only", async () => {
    await expect(db.query("DELETE FROM access_audit")).rejects.toThrow(/append-only/);
  });

  it("lets step-up challenges carry every share purpose, including approve, locate and transfer", async () => {
    const core = createPgDataStores(db);
    const userId = uuid();
    await core.users.createIfAbsent({
      id: userId,
      phoneKey: hex64(),
      phoneMasked: "+976****2233",
      createdAt: T0,
    });
    const sessionId = uuid();
    await core.sessions.createSession({
      id: sessionId,
      userId,
      deviceName: null,
      clientKind: "app",
      createdAt: T0,
      lastUsedAt: T0,
      expiresAt: T0 + DAY,
      revokedAt: null,
      revokeReason: null,
    });
    const steps = new PgStepUpStore(db);
    const challenge = {
      id: uuid(),
      sessionId,
      userId,
      purpose: stepUpSharePurpose(DEVICE, { kind: "invite" }),
      nonce: "A".repeat(43),
      createdAt: T0,
      expiresAt: T0 + 60_000,
    };
    await steps.putChallenge(challenge);
    expect(await steps.takeChallenge(challenge.id, sessionId)).toEqual(challenge);
    await expect(steps.putChallenge({ ...challenge, id: uuid(), purpose: "other:OBDA1" })).rejects.toThrow();
    const grant = uuid();
    for (const purpose of [
      stepUpSharePurpose(DEVICE, { kind: "approve", grantId: grant }),
      stepUpSharePurpose(DEVICE, { kind: "locate", grantId: grant }),
      stepUpOrgTransferPurpose(grant),
      stepUpSmsKeyRevokePurpose(DEVICE),
    ]) {
      const c = { ...challenge, id: uuid(), purpose };
      await steps.putChallenge(c);
      expect(await steps.takeChallenge(c.id, sessionId)).toEqual(c);
    }
    await expect(
      steps.putChallenge({ ...challenge, id: uuid(), purpose: `org:${grant}:everything` }),
    ).rejects.toThrow();
  });
});
