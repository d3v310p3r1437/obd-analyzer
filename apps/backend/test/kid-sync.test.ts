import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  type KidTableEnvelope,
  type KidTableEntry,
  canonicalJson,
  kidTableAckSchema,
  verifyKidTable,
} from "@obda/protocol";
import { describe, expect, it } from "vitest";
import { LocalDevCommandSigner, NoCommandSigner } from "../src/adapters/command-signer.js";
import { MemoryKidSyncAuditStore, MemoryKidSyncStore } from "../src/adapters/memory-kid-sync.js";
import { createServices } from "../src/app.js";
import type { KidSyncService } from "../src/commands/kid-sync-service.js";
import { userKid } from "../src/commands/schema.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import { MqttBridge } from "../src/telemetry/mqtt-bridge.js";
import {
  FakeMqttTransport,
  PHONE_A,
  PHONE_B,
  TEST_SECRET,
  type TestApp,
  createTestApp,
  login,
  testConfig,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const CODE = "7K3M-9QX2-H4TB";
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const KID_SYNC_ON = {
  COMMAND_SIGNER: "local-dev",
  COMMAND_SIGNER_KEY_FILE: "/run/obda/dev-command-key.pem",
  KID_SYNC: "on",
};

const KEY_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

interface Setup {
  app: TestApp;
  audit: MemoryKidSyncAuditStore;
  kidSync: KidSyncService;
  signer: LocalDevCommandSigner;
  transport: FakeMqttTransport;
  bridge: MqttBridge;
  auth: { userId: string; sessionId: string };
  authB: { userId: string; sessionId: string };
  carA: string;
  carB: string;
}

async function setup(): Promise<Setup> {
  const signer = LocalDevCommandSigner.fromPem(KEY_PEM);
  const transport = new FakeMqttTransport();
  const audit = new MemoryKidSyncAuditStore();
  const app = createTestApp(KID_SYNC_ON, {
    commandSigner: signer,
    mqttTransport: transport,
    kidSyncStores: { store: new MemoryKidSyncStore(), audit },
  });
  const kidSync = app.services.kidSync;
  if (kidSync === null) throw new Error("kid sync not created");
  const a = await login(app, PHONE_A);
  const b = await login(app, PHONE_B);
  const carA = (await app.services.vehicles.create(a.userId, { name: "A" })).id;
  const carB = (await app.services.vehicles.create(b.userId, { name: "B" })).id;
  await app.services.devices.register({
    deviceId: DEVICE,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    claimCode: normalizeClaimCode(CODE),
  });
  const bridge = new MqttBridge({
    transport,
    ingest: app.services.telemetry,
    commands: app.services.commands,
    kidSync,
    clock: app.clock,
    logger: app.logger,
  });
  return {
    app,
    audit,
    kidSync,
    signer,
    transport,
    bridge,
    auth: await app.api.authenticate(`Bearer ${a.tokens.accessToken}`),
    authB: await app.api.authenticate(`Bearer ${b.tokens.accessToken}`),
    carA,
    carB,
  };
}

const claim = (s: Setup, auth: Setup["auth"], vehicleId: string) =>
  s.app.api.claimDevice(auth, { deviceId: DEVICE, claimCode: CODE, vehicleId, locationConsent: true });

/** The kid tables published so far (topic checked), oldest first. */
function tables(s: Setup): KidTableEnvelope[] {
  return s.transport.published
    .filter((m) => m.topic === `v1/dev/${DEVICE}/admin`)
    .map((m) => {
      expect(m.qos).toBe(1);
      return JSON.parse(m.payload) as KidTableEnvelope;
    });
}

function lastTable(s: Setup): KidTableEnvelope {
  const t = tables(s).at(-1);
  if (t === undefined) throw new Error("no kid table published");
  return t;
}

/** What a device does with an envelope: the protocol check against the signer's public key. */
function deviceCheck(s: Setup, env: unknown, currentVer: number) {
  return verifyKidTable(env, {
    publicKey: s.signer.publicKey,
    deviceId: DEVICE,
    currentVer,
    clockTrusted: true,
    now: Math.floor(s.app.clock.now() / 1000),
  });
}

const owner = (s: Setup, userId: string, epoch: number, revoked: boolean): KidTableEntry => ({
  epoch,
  kid: userKid(s.app.services.keys, DEVICE, userId, epoch),
  revoked,
  role: "owner",
  user_id: userId,
});

const ackBytes = (fields: Record<string, unknown>) => new TextEncoder().encode(canonicalJson(fields));

const ack = (s: Setup, status: string, tableVer: number, curVer: number, reason?: string) =>
  s.bridge.handle({
    topic: `v1/dev/${DEVICE}/admin_ack`,
    payload: ackBytes({
      cur_ver: curVer,
      ...(reason === undefined ? {} : { reason }),
      status,
      table_ver: tableVer,
      ts: 0,
      type: "kid_table",
      v: 1,
    }),
  });

const telemetry = (s: Setup) =>
  s.bridge.handle({
    topic: `v1/dev/${DEVICE}/telemetry`,
    payload: new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        ts: Math.floor(s.app.clock.now() / 1000),
        pwr: "STANDBY",
        vbat_mv: 12_600,
        ign: false,
      }),
    ),
  });

const audit = async (s: Setup) => (await s.audit.listForDevice(DEVICE, 100)).reverse();

describe("kid sync configuration", () => {
  it("is off by default and creates nothing", () => {
    const app = createTestApp();
    expect(app.config.commands.kidSync.enabled).toBe(false);
    expect(app.services.kidSync).toBeNull();
  });

  it("refuses KID_SYNC=on without a signing key", () => {
    let problems: string[] = [];
    try {
      loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET, KID_SYNC: "on" });
    } catch (err) {
      if (err instanceof ConfigError) problems = err.problems;
    }
    expect(problems.some((p) => p.startsWith("KID_SYNC"))).toBe(true);
    expect(() => loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET, KID_SYNC: "yes" })).toThrow(
      ConfigError,
    );
  });

  it("refuses to start without a broker connection or with a signer that cannot sign tables", () => {
    const signer = LocalDevCommandSigner.fromPem(KEY_PEM);
    expect(() => createServices(testConfig(KID_SYNC_ON), { commandSigner: signer })).toThrow(
      /broker connection/,
    );
    const config = {
      ...testConfig(KID_SYNC_ON),
      commands: { ...testConfig(KID_SYNC_ON).commands, signer: "none" as const },
    };
    expect(() =>
      createServices(config, {
        commandSigner: new NoCommandSigner(),
        mqttTransport: new FakeMqttTransport(),
      }),
    ).toThrow(/cannot sign kid tables/);
  });

  it("reads the resend interval and the table lifetime", () => {
    const c = testConfig({ ...KID_SYNC_ON, KID_SYNC_RESEND_SECONDS: "120", KID_SYNC_TTL_SECONDS: "600" });
    expect(c.commands.kidSync).toMatchObject({
      enabled: true,
      resendIntervalMs: 120 * SECOND,
      ttlMs: 600 * SECOND,
    });
    expect(() => testConfig({ ...KID_SYNC_ON, KID_SYNC_RESEND_SECONDS: "5" })).toThrow(ConfigError);
  });

  it("subscribes to admin_ack only with the sync", async () => {
    const s = await setup();
    expect(s.bridge.subscriptions().map((x) => x.filter)).toContain("$share/obda/v1/dev/+/admin_ack");
    const plain = new MqttBridge({
      transport: s.transport,
      ingest: s.app.services.telemetry,
      clock: s.app.clock,
      logger: s.app.logger,
    });
    expect(plain.subscriptions().map((x) => x.filter)).not.toContain("$share/obda/v1/dev/+/admin_ack");
    expect(await plain.handle({ topic: `v1/dev/${DEVICE}/admin_ack`, payload: new Uint8Array() })).toBe(
      "bad_topic",
    );
  });
});

describe("kid table on ownership changes", () => {
  it("claim publishes the owner's kid, signed like a command and accepted by a fresh device", async () => {
    const s = await setup();
    expect(tables(s)).toEqual([]); // registered, unclaimed: nothing to say
    await claim(s, s.auth, s.carA);
    const env = lastTable(s);
    const check = deviceCheck(s, env, 0);
    expect(check.ok).toBe(true);
    expect(env.payload.kids).toEqual([owner(s, s.auth.userId, 1, false)]);
    expect(env.payload.table_ver).toBeGreaterThanOrEqual(Math.floor(s.app.clock.now() / 1000));
    expect(env.payload.expires_at - env.payload.issued_at).toBe(300);
    expect(new TextEncoder().encode(canonicalJson(env)).length).toBeLessThanOrEqual(1024);
    const log = await audit(s);
    expect(log.map((e) => [e.event, e.trigger, e.activeKids, e.revokedKids])).toEqual([
      ["sent", "claim", 1, 0],
    ]);
    expect(log[0]?.signerKeyId).toBe(s.signer.keyId);
    // The audit never holds a user id or a kid.
    expect(JSON.stringify(log)).not.toContain(s.auth.userId);
    expect(JSON.stringify(log)).not.toContain(env.payload.kids[0]!.kid);
  });

  it("the kid of a signed command is the one in the table", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const table = lastTable(s);
    await s.app.step.createCommand(s.auth, DEVICE, {
      command: "STATUS",
      idempotencyKey: "kid-sync-idem-0001",
    });
    const cmd = s.transport.published.find((m) => m.topic === `v1/dev/${DEVICE}/cmd`);
    expect(cmd).toBeDefined();
    const payload = (JSON.parse(cmd!.payload) as { payload: { kid: string } }).payload;
    expect(payload.kid).toBe(table.payload.kids[0]!.kid);
  });

  it("unbind revokes the old kid before a new owner's kid exists; transfer keeps it revoked", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const t1 = lastTable(s);
    s.app.clock.advance(SECOND);
    await s.app.step.unbindDevice(s.auth, DEVICE);
    const t2 = lastTable(s);
    expect(t2.payload.table_ver).toBeGreaterThan(t1.payload.table_ver);
    expect(t2.payload.kids).toEqual([owner(s, s.auth.userId, 1, true)]);

    await claim(s, s.authB, s.carB);
    const t3 = lastTable(s);
    expect(t3.payload.table_ver).toBeGreaterThan(t2.payload.table_ver);
    // New owner first (epoch 2), the previous owner's kid still revoked in the same table.
    expect(t3.payload.kids).toEqual([owner(s, s.authB.userId, 2, false), owner(s, s.auth.userId, 1, true)]);
    expect(t3.payload.kids[0]!.kid).not.toBe(t1.payload.kids[0]!.kid);

    // A device that missed the unbind message goes straight from t1 to t3: the old kid is revoked at once.
    expect(deviceCheck(s, t3, t1.payload.table_ver).ok).toBe(true);
    // Replays of the older tables are refused by a device holding t3.
    expect(deviceCheck(s, t1, t3.payload.table_ver)).toEqual({ ok: false, reason: "STALE" });
    expect(deviceCheck(s, t2, t3.payload.table_ver)).toEqual({ ok: false, reason: "STALE" });
    expect(deviceCheck(s, t3, t3.payload.table_ver)).toEqual({ ok: false, reason: "CURRENT" });

    expect((await audit(s)).map((e) => e.trigger)).toEqual(["claim", "unbind", "claim"]);
  });

  it("account deletion revokes the owner's kid", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    await s.app.step.deleteAccount(s.auth, { confirm: "DELETE" });
    expect(lastTable(s).payload.kids).toEqual([owner(s, s.auth.userId, 1, true)]);
    expect((await audit(s)).at(-1)?.trigger).toBe("account_deleted");
  });

  it("versions keep rising within one second", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    await s.app.step.unbindDevice(s.auth, DEVICE);
    await claim(s, s.authB, s.carB);
    const versions = tables(s).map((t) => t.payload.table_ver);
    expect(versions).toEqual([...versions].sort((x, y) => x - y));
    expect(new Set(versions).size).toBe(3);
  });

  it("keeps at most 8 entries, active first, newest revoked next, within one message", async () => {
    const s = await setup();
    for (let i = 0; i < 10; i++) {
      await claim(s, s.auth, s.carA);
      await s.app.step.unbindDevice(s.auth, DEVICE);
      // Claim tries per user and device are limited per hour (the right code counts as a try too).
      s.app.clock.advance(13 * 60_000);
    }
    await claim(s, s.authB, s.carB);
    const t = lastTable(s);
    // Uuid user ids: eight such entries pass 1024 bytes (with room kept for the widest counter floors), so
    // the oldest revoked ones are dropped as well.
    expect(t.payload.kids.length).toBeGreaterThanOrEqual(6);
    expect(t.payload.kids.length).toBeLessThanOrEqual(8);
    expect(t.payload.kids[0]).toEqual(owner(s, s.authB.userId, 11, false));
    const epochs = t.payload.kids.slice(1).map((k) => k.epoch);
    expect(epochs).toEqual([10, 9, 8, 7, 6, 5, 4].slice(0, epochs.length));
    expect(t.payload.kids.slice(1).every((k) => k.revoked)).toBe(true);
    expect(new TextEncoder().encode(canonicalJson(t)).length).toBeLessThanOrEqual(1024);
    expect(deviceCheck(s, t, 0).ok).toBe(true);

    // Short ids: the entry limit, not the size, cuts the table.
    const device = await s.app.repos.devices.get(DEVICE);
    const short = (n: number): KidTableEntry => ({
      epoch: n,
      kid: `k${n}`,
      revoked: true,
      role: "owner",
      user_id: `u${n}`,
    });
    const built = s.kidSync.desiredEntries(device!, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(short));
    expect(built).toHaveLength(8);
    expect(built![0]).toEqual(owner(s, s.authB.userId, 11, false));
    expect(built!.slice(1).map((e) => e.epoch)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("drops the oldest revoked entries when long ids would not fit in one message", async () => {
    const s = await setup();
    const device = await s.app.repos.devices.get(DEVICE);
    const long = (n: number): KidTableEntry => ({
      epoch: n,
      kid: `k${n}`,
      revoked: true,
      role: "owner",
      user_id: `u${String(n).padStart(63, "x")}`,
    });
    const built = s.kidSync.desiredEntries(device!, [1, 2, 3, 4, 5, 6, 7, 8].map(long));
    expect(built).not.toBeNull();
    expect(built!.length).toBeLessThan(8);
    expect(built!.map((e) => e.epoch)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].slice(0, built!.length));
  });
});

describe("key generations and counter floors (command-protocol §9.2)", () => {
  it("an active entry carries its key generation and SMS grant floor; a revoked one keeps gen only", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const device = await s.app.repos.devices.get(DEVICE);
    const previous: KidTableEntry[] = [
      {
        ctr_floor: 1_766_000_000,
        epoch: 1,
        gen: 2,
        kid: "oldgen2",
        revoked: false,
        role: "owner",
        user_id: "u_x",
      },
    ];
    const built = s.kidSync.desiredEntries(
      device!,
      previous,
      [],
      [{ deviceId: DEVICE, subject: s.auth.userId, gen: 3, ctrFloor: 1_766_000_500, updatedAt: 0 }],
    );
    expect(built).toEqual([
      {
        ctr_floor: 1_766_000_500,
        epoch: 1,
        gen: 3,
        kid: userKid(s.app.services.keys, DEVICE, s.auth.userId, 1, 3),
        revoked: false,
        role: "owner",
        user_id: s.auth.userId,
      },
      { epoch: 1, gen: 2, kid: "oldgen2", revoked: true, role: "owner", user_id: "u_x" },
    ]);
    // Generation 0 and no grant: the entry is exactly what it was before generations existed.
    expect(s.kidSync.desiredEntries(device!, [])).toEqual([owner(s, s.auth.userId, 1, false)]);
  });

  it("every table carries the device's last server counter, a resend too (mqtt_ctr_floor)", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const first = lastTable(s).payload;
    expect(first.mqtt_ctr_floor).toBeUndefined(); // no command yet
    await s.app.api.createCommand(s.auth, DEVICE, {
      command: "STATUS",
      idempotencyKey: "kid-sync-idem-floor1",
    });
    const cmd = s.transport.published.filter((m) => m.topic === `v1/dev/${DEVICE}/cmd`).at(-1)!;
    const ctr = (JSON.parse(cmd.payload) as { payload: { ctr: number } }).payload.ctr;
    s.app.clock.advance(2 * MINUTE);
    await s.kidSync.unknownKid(DEVICE); // e.g. the device lost its NVS: same version, today's floors
    const resent = lastTable(s).payload;
    expect(resent.table_ver).toBe(first.table_ver);
    expect(resent.kids).toEqual(first.kids);
    expect(resent.mqtt_ctr_floor).toBe(ctr);
    expect(deviceCheck(s, lastTable(s), 0)).toMatchObject({ ok: true });
  });
});

describe("device acks and resends", () => {
  it("an APPLIED ack confirms the table; nothing is resent afterwards", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v = lastTable(s).payload.table_ver;
    expect(await ack(s, "APPLIED", v, v)).toBe("kid_acked");
    expect(await ack(s, "CURRENT", v, v)).toBe("kid_duplicate");
    s.app.clock.advance(2 * MINUTE);
    const before = tables(s).length;
    expect(await telemetry(s)).toBe("accepted");
    expect(tables(s)).toHaveLength(before);
    expect((await audit(s)).map((e) => e.event)).toEqual(["sent", "acked"]);
  });

  it("an unconfirmed table is resent (same version, signed afresh) when the device is seen again", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const first = lastTable(s);
    s.app.clock.advance(30 * SECOND);
    await telemetry(s); // within the resend interval: nothing
    expect(tables(s)).toHaveLength(1);
    s.app.clock.advance(31 * SECOND);
    expect(await telemetry(s)).toBe("accepted");
    expect(tables(s)).toHaveLength(2);
    const again = lastTable(s);
    expect(again.payload.table_ver).toBe(first.payload.table_ver);
    expect(again.payload.kids).toEqual(first.payload.kids);
    expect(again.payload.issued_at).toBeGreaterThan(first.payload.issued_at);
    // The device that already applied the first copy answers CURRENT: that confirms it too.
    expect(deviceCheck(s, again, first.payload.table_ver)).toEqual({ ok: false, reason: "CURRENT" });
    expect(await ack(s, "CURRENT", first.payload.table_ver, first.payload.table_ver)).toBe("kid_acked");
    expect((await audit(s)).map((e) => [e.event, e.trigger, e.reason])).toEqual([
      ["sent", "claim", null],
      ["sent", "seen", "RESEND"],
      ["acked", "ack", "CURRENT"],
    ]);
  });

  it("a failed publish is audited and retried when the device is seen", async () => {
    const s = await setup();
    s.transport.failPublish = new Error("not connected");
    await claim(s, s.auth, s.carA); // the claim itself still succeeds
    expect(tables(s)).toEqual([]);
    s.transport.failPublish = null;
    await telemetry(s);
    expect(tables(s)).toHaveLength(1);
    expect((await audit(s)).map((e) => e.event)).toEqual(["publish_failed", "sent"]);
  });

  it("a device holding a newer version than the server knows gets a version above it", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v = lastTable(s).payload.table_ver;
    expect(await ack(s, "STALE", v, v + 500)).toBe("kid_resync");
    const next = lastTable(s);
    expect(next.payload.table_ver).toBe(v + 501);
    expect(next.payload.kids).toEqual([owner(s, s.auth.userId, 1, false)]);
    expect(deviceCheck(s, next, v + 500).ok).toBe(true);
    expect(await ack(s, "APPLIED", v + 501, v + 501)).toBe("kid_acked");
  });

  it("records a refusal and resends later", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v = lastTable(s).payload.table_ver;
    expect(await ack(s, "REJECTED", v, 0, "EXPIRED")).toBe("kid_rejected");
    expect(await ack(s, "REJECTED", v - 1, 0, "EXPIRED")).toBe("kid_stale_ack");
    expect((await audit(s)).at(-1)).toMatchObject({ event: "rejected", reason: "EXPIRED" });
    s.app.clock.advance(MINUTE);
    await telemetry(s);
    expect(tables(s)).toHaveLength(2);
  });

  it("an ack for an older table does not confirm the current one", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v1 = lastTable(s).payload.table_ver;
    await s.app.step.unbindDevice(s.auth, DEVICE);
    const v2 = lastTable(s).payload.table_ver;
    expect(await ack(s, "APPLIED", v1, v1)).toBe("kid_stale_ack");
    expect(await ack(s, "APPLIED", v2, v2)).toBe("kid_acked");
  });

  it("a command answered UNKNOWN_KID sends the table again, even when it was confirmed", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v = lastTable(s).payload.table_ver;
    await ack(s, "APPLIED", v, v);
    await s.app.step.createCommand(s.auth, DEVICE, {
      command: "STATUS",
      idempotencyKey: "kid-sync-idem-0002",
    });
    const cmd = s.transport.published.filter((m) => m.topic === `v1/dev/${DEVICE}/cmd`).at(-1)!;
    const p = (JSON.parse(cmd.payload) as { payload: { cmd: string; cmd_id: string; ctr: number } }).payload;
    const outcome = await s.bridge.handle({
      topic: `v1/dev/${DEVICE}/result`,
      payload: new TextEncoder().encode(
        canonicalJson({
          cmd: p.cmd,
          cmd_id: p.cmd_id,
          ctr: p.ctr,
          reason: "UNKNOWN_KID",
          status: "DENIED",
          ts: 0,
          v: 1,
        }),
      ),
    });
    expect(outcome).toBe("cmd_completed");
    expect(tables(s)).toHaveLength(2);
    expect(lastTable(s).payload.table_ver).toBe(v);
    expect((await audit(s)).at(-1)).toMatchObject({ event: "sent", trigger: "unknown_kid" });
  });

  it.each([
    ["malformed", new TextEncoder().encode("{nope"), "kid_malformed"],
    ["too large", new Uint8Array(300).fill(0x20), "kid_too_large"],
    [
      "schema",
      ackBytes({ cur_ver: 1, status: "APPLIED", table_ver: 1, ts: 0, type: "kid_table", v: 1, extra: 1 }),
      "kid_schema",
    ],
  ])("refuses a %s ack", async (_name, payload, expected) => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    expect(await s.bridge.handle({ topic: `v1/dev/${DEVICE}/admin_ack`, payload })).toBe(expected);
  });

  it("answers unknown_device for an ack from a device without a table", async () => {
    const s = await setup();
    expect(await ack(s, "APPLIED", 1, 1)).toBe("kid_unknown_device");
  });

  it("rate limits acks per device", async () => {
    const s = await setup();
    await claim(s, s.auth, s.carA);
    const v = lastTable(s).payload.table_ver;
    const outcomes: string[] = [];
    for (let i = 0; i < 61; i++) outcomes.push(await ack(s, "CURRENT", v, v));
    expect(outcomes.at(-1)).toBe("kid_rate_limited");
  });

  it("takes the device's golden acks (docs/specs/test-vectors/kid-table-v1.json)", async () => {
    const path = fileURLToPath(
      new URL("../../../docs/specs/test-vectors/kid-table-v1.json", import.meta.url),
    );
    const v = JSON.parse(await readFile(path, "utf8")) as { acks: { json: string }[] };
    expect(v.acks.length).toBeGreaterThan(0);
    for (const a of v.acks) expect(kidTableAckSchema.safeParse(JSON.parse(a.json)).success).toBe(true);
    // The first golden ack confirms a table through the bridge, byte for byte as the firmware sends it.
    const s = await setup();
    await claim(s, s.auth, s.carA);
    expect(
      await s.bridge.handle({
        topic: `v1/dev/${DEVICE}/admin_ack`,
        payload: new TextEncoder().encode(v.acks[0]!.json),
      }),
    ).toBe("kid_stale_ack");
  });
});
