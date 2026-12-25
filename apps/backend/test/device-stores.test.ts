import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MemoryAlertStore,
  MemoryDeviceRepository,
  MemoryTelemetryStore,
} from "../src/adapters/memory-devices.js";
import { createPgDataStores } from "../src/adapters/postgres/core.js";
import { createPgDeviceStores } from "../src/adapters/postgres/devices.js";
import {
  COMMANDS_SQL,
  CORE_STORES_SQL,
  DEVICES_SQL,
  MIGRATIONS,
  migrate,
  migrationChecksum,
} from "../src/adapters/postgres/migrations.js";
import { type PoolLike, pgTransactional } from "../src/adapters/postgres/pool.js";
import { SESSION_HARDENING_SQL, STEP_UP_SQL } from "../src/adapters/postgres/step-up.js";
import { ACCESS_SQL, SHARING_POLICY_SQL } from "../src/adapters/postgres/access.js";
import { ORGS_SQL } from "../src/adapters/postgres/orgs.js";
import { RATE_LIMITS_SQL } from "../src/adapters/postgres/rate-limit.js";
import { KID_SYNC_SQL } from "../src/adapters/postgres/kid-sync.js";
import { SMS_KEY_STATE_SQL } from "../src/adapters/postgres/sms-key-state.js";
import { initialAlertState } from "../src/alerts/rules.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import type {
  AlertRecord,
  AlertStore,
  DeviceRecord,
  DeviceRepository,
  NewTelemetryPoint,
  TelemetryStore,
} from "../src/ports/devices.js";
import type { SqlClient, SqlTransactionalClient } from "../src/ports/sql.js";
import { MqttBridge } from "../src/telemetry/mqtt-bridge.js";
import { TELEMETRY_PLAIN_SQL, TELEMETRY_TIMESCALE_SQL } from "../src/telemetry/timescale.js";
import { FakeMqttTransport, createTestApp, login, randomPhone, uuid } from "./helpers.js";

interface Stores {
  devices: DeviceRepository;
  telemetry: TelemetryStore;
  alerts: AlertStore;
}

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0, 123);

function device(id: string, over: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    status: "active",
    claimCodeHash: "a".repeat(64),
    claimFailures: 0,
    claimLockedUntil: null,
    binding: null,
    keyEpoch: 1,
    certificate: null,
    createdAt: T0,
    updatedAt: T0,
    lastSeenAt: null,
    version: 1,
    ...over,
  };
}

const binding = (n: number, userId = uuid(100)) => ({
  id: uuid(n),
  userId,
  vehicleId: uuid(n + 1000),
  locationConsent: true,
  claimedAt: T0 + 7,
});

function point(deviceId: string, bindingId: string, ts: number, over: Partial<NewTelemetryPoint> = {}) {
  const p: NewTelemetryPoint = {
    deviceId,
    bindingId,
    ts,
    receivedAt: ts + 250,
    powerState: "STANDBY",
    batteryMv: 12_600,
    ignition: false,
    latE7: 479_184_500,
    lonE7: 1_069_175_800,
    speedKmh: null,
    dtcs: null,
    motion: null,
    coolantC: null,
    ...over,
  };
  return p;
}

function alert(n: number, deviceId: string, bindingId: string, createdAt: number): AlertRecord {
  return {
    id: uuid(5000 + n),
    deviceId,
    bindingId,
    userId: uuid(100),
    vehicleId: uuid(200),
    type: "battery_low",
    severity: "warning",
    at: createdAt - 1000,
    createdAt,
    details: { batteryMv: 12_100 },
  };
}

/** The behaviour every implementation of the device ports must share (memory = reference). */
function storeContract(name: string, make: () => Promise<Stores>) {
  describe(`device stores: ${name}`, () => {
    let s: Stores;
    beforeEach(async () => {
      s = await make();
    });

    it("creates once, reads back exactly, and compares-and-sets on the version", async () => {
      const d = device("OBDA0000000001", {
        claimLockedUntil: T0 + 3_600_000,
        certificate: {
          serialNumber: "0a1b",
          fingerprintSha256: "f".repeat(64),
          notBefore: T0,
          notAfter: T0 + 1000,
          issuedAt: T0 + 1,
        },
      });
      expect(await s.devices.create(d)).toBe(true);
      expect(await s.devices.create({ ...d, hardwareRev: "revB" })).toBe(false);
      expect(await s.devices.get(d.id)).toEqual(d);
      expect(await s.devices.get("OBDA0000000009")).toBeNull();

      const bound = { ...d, binding: binding(1), version: 2, updatedAt: T0 + 5 };
      expect(await s.devices.compareAndSet(bound, 2)).toBe(false);
      expect(await s.devices.compareAndSet(bound, 1)).toBe(true);
      expect(await s.devices.get(d.id)).toEqual(bound);
      const unbound = { ...bound, binding: null, keyEpoch: 2, certificate: null, version: 3 };
      expect(await s.devices.compareAndSet(unbound, 2)).toBe(true);
      expect(await s.devices.get(d.id)).toEqual(unbound);
    });

    it("lists a user's devices and pages bound devices by id", async () => {
      const ids = ["OBDA_c", "OBDA-a", "OBDAb", "OBDA0", "OBDAz"];
      for (const [i, id] of ids.entries()) {
        await s.devices.create(
          device(id, { binding: i === 3 ? null : binding(i + 1, uuid(i % 2 ? 100 : 101)) }),
        );
      }
      // Byte order, as the in-memory adapter compares strings.
      expect((await s.devices.listByUser(uuid(101))).map((d) => d.id)).toEqual(["OBDA_c", "OBDAb", "OBDAz"]);
      expect((await s.devices.listByUser(uuid(100))).map((d) => d.id)).toEqual(["OBDA-a"]);
      expect((await s.devices.listBound(null, 2)).map((d) => d.id)).toEqual(["OBDA-a", "OBDA_c"]);
      expect((await s.devices.listBound("OBDA_c", 2)).map((d) => d.id)).toEqual(["OBDAb", "OBDAz"]);
      expect(await s.devices.listBound("OBDAz", 2)).toEqual([]);
    });

    it("touch only moves lastSeenAt forward and keeps the version", async () => {
      await s.devices.create(device("OBDA1"));
      await s.devices.touch("OBDA1", T0 + 500);
      await s.devices.touch("OBDA1", T0 + 100);
      await s.devices.touch("OBDA-missing", T0);
      const d = await s.devices.get("OBDA1");
      expect(d?.lastSeenAt).toBe(T0 + 500);
      expect(d?.version).toBe(1);
    });

    it("stores telemetry per binding with keyset paging, location clearing and deletes", async () => {
      const b1 = uuid(1);
      const b2 = uuid(2);
      const a = await s.telemetry.append(point("OBDA1", b1, T0, { dtcs: ["P0301", "P0420"], motion: true }));
      const b = await s.telemetry.append(point("OBDA1", b1, T0, { coolantC: -40, speedKmh: 0 }));
      const c = await s.telemetry.append(point("OBDA1", b1, T0 + 1000, { latE7: null, lonE7: null }));
      await s.telemetry.append(point("OBDA1", b2, T0 + 2000)); // another owner
      expect(b.seq).toBeGreaterThan(a.seq);
      expect(a).toEqual({
        ...point("OBDA1", b1, T0, { dtcs: ["P0301", "P0420"], motion: true }),
        seq: a.seq,
      });

      expect(await s.telemetry.latest("OBDA1", b1)).toEqual(c);
      expect(await s.telemetry.latest("OBDA1", uuid(3))).toBeNull();

      const q = { deviceId: "OBDA1", bindingId: b1, from: T0, to: T0 + 1001, limit: 2 };
      expect(await s.telemetry.range({ ...q, after: null })).toEqual([a, b]);
      expect(await s.telemetry.range({ ...q, after: { ts: b.ts, seq: b.seq } })).toEqual([c]);
      expect(await s.telemetry.range({ ...q, to: T0 + 1000, after: null, limit: 10 })).toEqual([a, b]);

      await s.telemetry.clearLocation("OBDA1", b1);
      expect((await s.telemetry.range({ ...q, after: null, limit: 10 })).map((p) => p.latE7)).toEqual([
        null,
        null,
        null,
      ]);
      expect((await s.telemetry.latest("OBDA1", b2))?.latE7).toBe(479_184_500);

      expect(await s.telemetry.deleteOlderThan(T0 + 1000)).toBe(2);
      await s.telemetry.deleteBinding("OBDA1", b2);
      expect(await s.telemetry.latest("OBDA1", b2)).toBeNull();
      expect(await s.telemetry.latest("OBDA1", b1)).toEqual({ ...c });
    });

    it("keeps alert state and alerts per binding, newest first", async () => {
      const b1 = uuid(1);
      expect(await s.alerts.getState("OBDA1", b1)).toBeNull();
      const state = { ...initialAlertState(), battery: "low" as const, dtcs: ["P0301"], lastTs: T0 };
      await s.alerts.putState("OBDA1", b1, state);
      await s.alerts.putState("OBDA1", b1, { ...state, overheat: true });
      expect(await s.alerts.getState("OBDA1", b1)).toEqual({ ...state, overheat: true });

      const first = alert(1, "OBDA1", b1, T0);
      const second = {
        ...alert(2, "OBDA1", b1, T0),
        type: "new_dtc" as const,
        details: { codes: ["P0301"] },
      };
      const third = alert(3, "OBDA1", b1, T0 + 10);
      for (const x of [first, second, third, alert(4, "OBDA1", uuid(2), T0)]) await s.alerts.append(x);
      expect(await s.alerts.list("OBDA1", b1, 10)).toEqual([third, second, first]);
      expect(await s.alerts.list("OBDA1", b1, 1)).toEqual([third]);

      expect(await s.alerts.deleteOlderThan(T0 + 1)).toBe(3);
      await s.alerts.deleteBinding("OBDA1", b1);
      expect(await s.alerts.getState("OBDA1", b1)).toBeNull();
      expect(await s.alerts.list("OBDA1", b1, 10)).toEqual([]);
    });
  });
}

storeContract("memory", async () => ({
  devices: new MemoryDeviceRepository(),
  telemetry: new MemoryTelemetryStore(),
  alerts: new MemoryAlertStore(),
}));

describe("SQL migrations", () => {
  const sqlDir = fileURLToPath(new URL("../sql/", import.meta.url));

  it("are exactly the files in apps/backend/sql/, with the same text", async () => {
    const files = (await readdir(sqlDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toEqual(MIGRATIONS.map((m) => `${m.id}.sql`));
    for (const m of MIGRATIONS) expect(await readFile(`${sqlDir}${m.id}.sql`, "utf8")).toBe(m.sql);
    expect(MIGRATIONS.map((m) => m.sql)).toEqual([
      TELEMETRY_TIMESCALE_SQL,
      DEVICES_SQL,
      COMMANDS_SQL,
      CORE_STORES_SQL,
      STEP_UP_SQL,
      ACCESS_SQL,
      ORGS_SQL,
      RATE_LIMITS_SQL,
      KID_SYNC_SQL,
      SMS_KEY_STATE_SQL,
      SESSION_HARDENING_SQL,
      SHARING_POLICY_SQL,
    ]);
  });

  it("the optional role split (deploy/postgres/separate-roles.sql) covers every append-only audit table", async () => {
    const script = await readFile(
      fileURLToPath(new URL("../../../deploy/postgres/separate-roles.sql", import.meta.url)),
      "utf8",
    );
    const audited = new Set<string>();
    for (const m of MIGRATIONS) {
      for (const match of m.sql.matchAll(/BEFORE UPDATE OR DELETE ON (\w+)/g)) audited.add(match[1] ?? "");
    }
    expect([...audited].sort()).toEqual([
      "access_audit",
      "command_audit",
      "kid_sync_audit",
      "organization_audit",
    ]);
    const revoke = /REVOKE UPDATE, DELETE ON ([\w, ]+) FROM :"app_role";/.exec(script)?.[1] ?? "";
    expect(
      revoke
        .split(",")
        .map((t) => t.trim())
        .sort(),
    ).toEqual([...audited].sort());
    // Never TRUNCATE, never DDL for the app role.
    expect(script).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";',
    );
    expect(script).toContain('REVOKE CREATE ON SCHEMA public FROM :"app_role";');
    expect(script).not.toMatch(/GRANT[^;]*TRUNCATE/);
  });

  it("telemetry is a TimescaleDB hypertable; retention is the job's, not a DB policy", () => {
    expect(TELEMETRY_TIMESCALE_SQL).toContain("create_hypertable('device_telemetry', 'ts'");
    expect(TELEMETRY_TIMESCALE_SQL).not.toContain("add_retention_policy");
  });

  /** Fake connection that records statements and answers the migrations table. */
  function fakeDb(applied: { id: string; checksum: string }[]) {
    const log: { text: string; values: unknown[] | undefined }[] = [];
    const client: SqlClient = {
      query: async (text, values) => {
        log.push({ text, values });
        return { rows: text.startsWith("SELECT id, checksum") ? applied : [], rowCount: 0 };
      },
    };
    const db: SqlTransactionalClient = { ...client, transaction: (fn) => fn(client) };
    return { db, log };
  }

  it("applies missing migrations once, under an advisory lock, recording their checksums", async () => {
    const first = MIGRATIONS[0]!;
    const { db, log } = fakeDb([{ id: first.id, checksum: migrationChecksum(first.sql) }]);
    expect(await migrate(db)).toEqual({
      applied: [
        "002_devices",
        "003_commands",
        "004_core_stores",
        "005_step_up",
        "006_access",
        "007_organizations",
        "008_rate_limits",
        "009_kid_sync",
        "010_sms_key_state",
        "011_session_hardening",
        "012_sharing_policy",
      ],
      alreadyApplied: [first.id],
      withoutExtension: [],
    });
    expect(log[0]?.text).toContain("pg_advisory_xact_lock");
    expect(log.some((l) => l.text === DEVICES_SQL)).toBe(true);
    expect(log.some((l) => l.text === first.sql)).toBe(false);
    const insert = log.find((l) => l.text.startsWith("INSERT INTO obda_schema_migrations"));
    expect(insert?.values).toEqual(["002_devices", migrationChecksum(DEVICES_SQL)]);
  });

  it("001 has a plain PostgreSQL variant: same text without the extension and the hypertable", () => {
    expect(TELEMETRY_PLAIN_SQL).not.toContain("timescaledb");
    expect(TELEMETRY_PLAIN_SQL).not.toContain("create_hypertable");
    const lines = (sql: string) => sql.split("\n").filter((l) => l.trim().length > 0);
    const removed = lines(TELEMETRY_TIMESCALE_SQL).filter((l) => !lines(TELEMETRY_PLAIN_SQL).includes(l));
    expect(removed).toHaveLength(2);
    expect(MIGRATIONS[0]?.withoutExtension).toEqual({ extension: "timescaledb", sql: TELEMETRY_PLAIN_SQL });
  });

  it("applies the plain variant of 001 where TimescaleDB is not available, and accepts it afterwards", async () => {
    const { db, log } = fakeDb([]);
    const result = await migrate(db);
    expect(result.withoutExtension).toEqual(["001_telemetry_timescale"]);
    expect(log.some((l) => l.text === TELEMETRY_PLAIN_SQL)).toBe(true);
    expect(log.some((l) => l.text === TELEMETRY_TIMESCALE_SQL)).toBe(false);
    const insert = log.find((l) => l.text.startsWith("INSERT INTO obda_schema_migrations"));
    expect(insert?.values).toEqual(["001_telemetry_timescale", migrationChecksum(TELEMETRY_PLAIN_SQL)]);
    // A database migrated either way is accepted on the next start.
    for (const sql of [TELEMETRY_PLAIN_SQL, TELEMETRY_TIMESCALE_SQL]) {
      const again = fakeDb([{ id: "001_telemetry_timescale", checksum: migrationChecksum(sql) }]);
      expect((await migrate(again.db)).alreadyApplied).toEqual(["001_telemetry_timescale"]);
    }
  });

  it("applies the TimescaleDB text where the extension is available", async () => {
    const log: string[] = [];
    const client: SqlClient = {
      query: async (text) => {
        log.push(text);
        return { rows: text.includes("pg_available_extensions") ? [{ "?column?": 1 }] : [], rowCount: 0 };
      },
    };
    const result = await migrate({ ...client, transaction: (fn) => fn(client) });
    expect(result.withoutExtension).toEqual([]);
    expect(log).toContain(TELEMETRY_TIMESCALE_SQL);
  });

  it("refuses a database where an applied migration's text has changed", async () => {
    const { db } = fakeDb([{ id: "001_telemetry_timescale", checksum: "0".repeat(64) }]);
    await expect(migrate(db)).rejects.toThrow(/001_telemetry_timescale/);
  });

  it("runs a transaction on one pooled connection and rolls back on failure", async () => {
    const log: string[] = [];
    const conn = {
      query: async (text: string) => {
        log.push(text);
        return { rows: [] };
      },
      release: (err?: Error | boolean) => log.push(err ? "destroy" : "release"),
    };
    const pool: PoolLike = { query: conn.query, connect: async () => conn };
    const db = pgTransactional(pool);
    await db.transaction((tx) => tx.query("SELECT 1"));
    await expect(db.transaction(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(log).toEqual(["BEGIN", "SELECT 1", "COMMIT", "release", "BEGIN", "ROLLBACK", "release"]);
  });

  it("adapters bind every value as a parameter", async () => {
    const texts: string[] = [];
    const values: unknown[][] = [];
    const db: SqlClient = {
      query: async (text, v) => {
        texts.push(text);
        values.push(v ?? []);
        return { rows: [], rowCount: 0 };
      },
    };
    const stores = createPgDeviceStores(db);
    const evil = "x'); DROP TABLE devices; --";
    await stores.devices.get(evil);
    await stores.devices.listByUser(evil);
    await stores.telemetry.deleteBinding(evil, evil);
    await stores.alerts.list(evil, evil, 5);
    for (const t of texts) expect(t).not.toContain("DROP TABLE");
    expect(values.flat()).toContain(evil);
  });
});

// Runs against a real TimescaleDB when OBDA_TIMESCALE_URL is set (CI starts one; see .github/workflows/ci.yml).
const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL + TimescaleDB", () => {
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: timescaleUrl, max: 4 });
    end = () => pool.end();
    db = pgTransactional(pool);
    await migrate(db);
    // Idempotent: a second run (another instance starting) applies nothing.
    expect((await migrate(db)).applied).toEqual([]);
  }, 60_000);

  afterAll(async () => {
    await end?.();
  });

  const reset = async () => {
    await db.query("TRUNCATE devices, device_telemetry, device_alerts, device_alert_state RESTART IDENTITY");
    // devices.user_id references users (004_core_stores): the contract's owners must exist.
    for (const n of [100, 101]) {
      await db.query(
        `INSERT INTO users (id, phone_key, phone_masked, created_at) VALUES ($1, $2, '+976****0000', now())
         ON CONFLICT DO NOTHING`,
        [uuid(n), n.toString(16).padStart(64, "d")],
      );
    }
  };

  it("device_telemetry is a hypertable", async () => {
    const { rows } = await db.query(
      "SELECT hypertable_name FROM timescaledb_information.hypertables WHERE hypertable_name = $1",
      ["device_telemetry"],
    );
    expect(rows).toHaveLength(1);
  });

  storeContract("postgres", async () => {
    await reset();
    return createPgDeviceStores(db);
  });

  it("a device can be bound only to a stored user", async () => {
    await reset();
    const stores = createPgDeviceStores(db);
    expect(await stores.devices.create(device("OBDA0000000009", { binding: binding(9, uuid(100)) }))).toBe(
      true,
    );
    await expect(
      stores.devices.create(device("OBDA0000000010", { binding: binding(10, uuid(999)) })),
    ).rejects.toThrow(/devices_user_fk/);
    // Nor can a user with a bound device be deleted (account deletion releases devices first).
    await expect(db.query("DELETE FROM users WHERE id = $1", [uuid(100)])).rejects.toThrow(/devices_user_fk/);
  });

  it("serves the services end to end: claim, MQTT ingest, alerts, unbind, account deletion", async () => {
    await reset();
    const app = createTestApp(
      {},
      { dataStores: createPgDataStores(db), deviceStores: createPgDeviceStores(db) },
    );
    const a = await login(app, randomPhone());
    const car = await app.services.vehicles.create(a.userId, { name: "Car" });
    await app.services.devices.register({
      deviceId: "OBDA0000000001",
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: normalizeClaimCode("7K3M-9QX2-H4TB"),
    });
    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    await app.api.claimDevice(auth, {
      deviceId: "OBDA0000000001",
      claimCode: "7K3M9QX2H4TB",
      vehicleId: car.id,
      locationConsent: true,
    });
    const transport = new FakeMqttTransport();
    const bridge = new MqttBridge({
      transport,
      ingest: app.services.telemetry,
      clock: app.clock,
      logger: app.logger,
    });
    await bridge.start();
    const ts = Math.floor(app.clock.now() / 1000);
    const outcome = await bridge.handle({
      topic: "v1/dev/OBDA0000000001/telemetry",
      payload: new TextEncoder().encode(
        JSON.stringify({ v: 1, ts, pwr: "STANDBY", vbat_mv: 11_700, ign: false, dtc: ["P0301"] }),
      ),
    });
    expect(outcome).toBe("accepted");
    expect((await app.api.latestTelemetry(auth, "OBDA0000000001")).point?.batteryMv).toBe(11_700);
    const types = (await app.api.listAlerts(auth, "OBDA0000000001", {})).map((x) => x.type).sort();
    expect(types).toEqual(["battery_cutoff", "new_dtc"]);
    await bridge.stop();

    await app.step.unbindDevice(auth, "OBDA0000000001");
    const { rows } = await db.query("SELECT count(*)::int AS n FROM device_telemetry");
    expect(rows[0]).toEqual({ n: 0 });

    // Bound again, then the account is deleted: the device is released before the user row goes.
    await app.api.claimDevice(auth, {
      deviceId: "OBDA0000000001",
      claimCode: "7K3M9QX2H4TB",
      vehicleId: car.id,
      locationConsent: false,
    });
    await app.services.privacy.deleteAccount(a.userId);
    const left = await db.query(
      "SELECT (SELECT count(*)::int FROM users WHERE id = $1) AS users, " +
        "(SELECT count(*)::int FROM devices WHERE user_id = $1) AS devices",
      [a.userId],
    );
    expect(left.rows[0]).toEqual({ users: 0, devices: 0 });
  }, 30_000);
});

// Runs against a PostgreSQL without TimescaleDB when OBDA_PG_URL is set (CI's pgvector service; the same case
// as Supabase on Postgres 17). Uses its own schema so the KB tests on that database are not touched.
const plainUrl = process.env.OBDA_PG_URL;

describe.skipIf(!plainUrl)("PostgreSQL without TimescaleDB", () => {
  const schema = "obda_plain_migrations_test";
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const admin = new Pool({ connectionString: plainUrl, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    const pool = new Pool({ connectionString: plainUrl, max: 4, options: `-c search_path=${schema}` });
    end = async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    };
    db = pgTransactional(pool);
    const { rows } = await db.query("SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'");
    expect(rows).toHaveLength(0);
    const first = await migrate(db);
    expect(first.withoutExtension).toEqual(["001_telemetry_timescale"]);
    expect(first.applied).toEqual(MIGRATIONS.map((m) => m.id));
    expect((await migrate(db)).applied).toEqual([]);
  }, 60_000);

  afterAll(async () => {
    await end?.();
  });

  storeContract("postgres-plain", async () => {
    await db.query("TRUNCATE devices, device_telemetry, device_alerts, device_alert_state RESTART IDENTITY");
    for (const n of [100, 101]) {
      await db.query(
        `INSERT INTO users (id, phone_key, phone_masked, created_at) VALUES ($1, $2, '+976****0000', now())
         ON CONFLICT DO NOTHING`,
        [uuid(n), n.toString(16).padStart(64, "d")],
      );
    }
    return createPgDeviceStores(db);
  });
});
