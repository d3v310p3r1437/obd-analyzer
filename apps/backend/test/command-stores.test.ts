import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryCommandAuditStore, MemoryCommandStore } from "../src/adapters/memory-commands.js";
import { createPgCommandStores } from "../src/adapters/postgres/commands.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import type {
  CommandAuditEntry,
  CommandAuditStore,
  CommandRecord,
  CommandStore,
} from "../src/ports/commands.js";
import type { SqlClient, SqlTransactionalClient } from "../src/ports/sql.js";
import { randomBytes } from "node:crypto";
import { uuid } from "./helpers.js";

interface Stores {
  commands: CommandStore;
  audit: CommandAuditStore;
  /** Device ids unique to this test (the audit log of a shared database cannot be emptied). */
  device: (n: number) => string;
  /** Record ids unique to this test, ordered by n. */
  id: (n: number) => string;
}

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0, 123);
let run = 0;
const prefix = () => `CMDT${Date.now().toString(36)}${(run += 1)}x`;
const DAY = 24 * 60 * 60 * 1000;

/** Fresh device and record ids for one test. */
function ids(): Pick<Stores, "device" | "id"> {
  const p = prefix();
  const hex = Array.from(randomBytes(4), (b) => b.toString(16).padStart(2, "0")).join("");
  return {
    device: (n) => `${p}${n}`,
    id: (n) => `${hex}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
  };
}

function command(
  s: Pick<Stores, "id">,
  n: number,
  deviceId: string,
  over: Partial<CommandRecord> = {},
): CommandRecord {
  return {
    id: s.id(7000 + n),
    deviceId,
    bindingId: uuid(1),
    userId: uuid(100),
    command: "LOCK",
    params: {},
    idempotencyKey: `idem-${String(n).padStart(12, "0")}`,
    status: "sent",
    reason: null,
    result: null,
    ctr: 1_765_000_000 + n,
    kid: "a1b2c3d4",
    signerKeyId: "0123456789abcdef",
    createdAt: T0 + n * 1000,
    updatedAt: T0 + n * 1000,
    expiresAt: T0 + n * 1000 + 30_000,
    resultDeadlineAt: T0 + n * 1000 + 150_000,
    ackedAt: null,
    completedAt: null,
    version: 1,
    ...over,
  };
}

function entry(
  s: Pick<Stores, "id">,
  n: number,
  deviceId: string,
  over: Partial<CommandAuditEntry> = {},
): CommandAuditEntry {
  return {
    id: s.id(9000 + n),
    at: T0 + n,
    event: "created",
    userId: uuid(100),
    sessionId: uuid(300),
    deviceId,
    commandId: s.id(7000 + n),
    command: "STATUS",
    status: "queued",
    reason: null,
    ctr: 42,
    kid: "a1b2c3d4",
    signerKeyId: "0123456789abcdef",
    hasLocation: false,
    ...over,
  };
}

/** The behaviour every implementation of the command ports must share (memory = reference). */
function storeContract(name: string, make: () => Promise<Stores>) {
  describe(`command stores: ${name}`, () => {
    let s: Stores;
    beforeEach(async () => {
      s = await make();
    });

    it("creates once per idempotency key, reads back exactly, compares-and-sets on the version", async () => {
      const d = s.device(1);
      const c = command(s, 1, d, { params: { garage_ack: true }, command: "ENGINE_START" });
      expect(await s.commands.create(c)).toEqual({ created: true, record: c });
      const retry = { ...c, id: s.id(7999), ctr: c.ctr + 1 };
      expect(await s.commands.create(retry)).toEqual({ created: false, record: c });
      expect(await s.commands.get(d, c.id)).toEqual(c);
      expect(await s.commands.get(s.device(2), c.id)).toBeNull();
      expect(await s.commands.get(d, s.id(7999))).toBeNull();
      expect(await s.commands.findByIdempotencyKey(c.userId, d, c.idempotencyKey)).toEqual(c);
      expect(await s.commands.findByIdempotencyKey(uuid(101), d, c.idempotencyKey)).toBeNull();
      // Another user may use the same key.
      expect((await s.commands.create({ ...retry, userId: uuid(101) })).created).toBe(true);

      const acked = {
        ...c,
        status: "succeeded" as const,
        reason: null,
        result: { batteryMv: 12_600, locked: true, latE7: 479_184_000, lonE7: 1_069_177_000 },
        ackedAt: T0 + 1500,
        completedAt: T0 + 2500,
        updatedAt: T0 + 2500,
        version: 2,
      };
      expect(await s.commands.compareAndSet(acked, 2)).toBe(false);
      expect(await s.commands.compareAndSet(acked, 1)).toBe(true);
      expect(await s.commands.get(d, c.id)).toEqual(acked);
      expect(await s.commands.compareAndSet({ ...acked, version: 3 }, 1)).toBe(false);
    });

    it("lists a binding newest first with a keyset cursor", async () => {
      const d = s.device(1);
      const a = command(s, 1, d);
      const b = command(s, 2, d, { createdAt: a.createdAt, id: s.id(7500) });
      const c = command(s, 3, d);
      const other = command(s, 4, d, { bindingId: uuid(2) });
      for (const x of [a, b, c, other]) await s.commands.create(x);
      const q = { deviceId: d, bindingId: uuid(1), before: null, limit: 10 };
      expect(await s.commands.list(q)).toEqual([c, b, a]);
      expect(await s.commands.list({ ...q, limit: 2 })).toEqual([c, b]);
      expect(await s.commands.list({ ...q, before: { createdAt: b.createdAt, id: b.id } })).toEqual([a]);
      expect(await s.commands.list({ ...q, before: { createdAt: c.createdAt, id: c.id } })).toEqual([b, a]);
    });

    it("lists open commands past their deadline, oldest first", async () => {
      // Older than every other test's commands: a shared database lists those too.
      const B = T0 - 10 * DAY;
      const at = (n: number) => ({
        createdAt: B + n * 1000,
        updatedAt: B + n * 1000,
        expiresAt: B + n * 1000 + 30_000,
        resultDeadlineAt: B + n * 1000 + 150_000,
      });
      const d = s.device(1);
      const queued = command(s, 1, d, { status: "queued", ...at(1) });
      const sent = command(s, 2, d, at(2));
      const acked = command(s, 3, d, { status: "acked", ackedAt: B, ...at(3) });
      const done = command(s, 4, d, { status: "succeeded", ...at(4) });
      for (const x of [queued, sent, acked, done]) await s.commands.create(x);
      expect(await s.commands.listExpirable(B, 10)).toEqual([]);
      const afterAck = B + 33_000;
      expect((await s.commands.listExpirable(afterAck, 10)).map((x) => x.id)).toEqual([queued.id, sent.id]);
      expect((await s.commands.listExpirable(afterAck, 1)).map((x) => x.id)).toEqual([queued.id]);
      const afterResult = B + 200_000;
      expect((await s.commands.listExpirable(afterResult, 10)).map((x) => x.id)).toEqual([
        queued.id,
        sent.id,
        acked.id,
      ]);
    });

    it("allocates strictly increasing counters per device, never below the floor", async () => {
      const d = s.device(1);
      expect(await s.commands.lastCounter(d)).toBe(0);
      expect(await s.commands.nextCounter(d, 1000)).toBe(1000);
      expect(await s.commands.nextCounter(d, 1000)).toBe(1001);
      expect(await s.commands.nextCounter(d, 900)).toBe(1002);
      expect(await s.commands.nextCounter(d, 5000)).toBe(5000);
      expect(await s.commands.nextCounter(s.device(2), 7)).toBe(7);
      expect(await s.commands.lastCounter(d)).toBe(5000); // the kid table's mqtt_ctr_floor
      expect(await s.commands.lastCounter(s.device(2))).toBe(7);
    });

    it("clears locations per binding and deletes per binding and by age", async () => {
      const d = s.device(1);
      const located = command(s, 1, d, { result: { latE7: 1, lonE7: 2, batteryMv: 12_000 } });
      const otherBinding = command(s, 2, d, { bindingId: uuid(2), result: { latE7: 3, lonE7: 4 } });
      const plain = command(s, 3, d, { result: { locked: true } });
      for (const x of [located, otherBinding, plain]) await s.commands.create(x);
      await s.commands.clearLocation(d, uuid(1));
      expect((await s.commands.get(d, located.id))?.result).toEqual({ batteryMv: 12_000 });
      expect((await s.commands.get(d, plain.id))?.result).toEqual({ locked: true });
      expect((await s.commands.get(d, otherBinding.id))?.result).toEqual({ latE7: 3, lonE7: 4 });

      await s.commands.deleteBinding(d, uuid(2));
      expect(await s.commands.get(d, otherBinding.id)).toBeNull();
      // The idempotency key of a deleted command is free again.
      expect((await s.commands.create({ ...otherBinding, id: s.id(7900) })).created).toBe(true);

      const before = located.createdAt + 1;
      const n = await s.commands.deleteOlderThan(before);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(await s.commands.get(d, located.id)).toBeNull();
      expect(await s.commands.get(d, plain.id)).toEqual(plain);
    });

    it("the audit log appends and reads newest first per device", async () => {
      const d = s.device(1);
      const first = entry(s, 1, d);
      const second = entry(s, 2, d, {
        event: "denied",
        sessionId: null,
        commandId: null,
        status: null,
        reason: "rate_limited",
        ctr: null,
        kid: null,
        signerKeyId: null,
      });
      const third = entry(s, 3, d, { event: "completed", status: "succeeded", hasLocation: true });
      for (const x of [first, second, third, entry(s, 4, s.device(2))]) await s.audit.append(x);
      expect(await s.audit.listForDevice(d, 10)).toEqual([third, second, first]);
      expect(await s.audit.listForDevice(d, 1)).toEqual([third]);
    });
  });
}

storeContract("memory", async () => ({
  commands: new MemoryCommandStore(),
  audit: new MemoryCommandAuditStore(),
  ...ids(),
}));

describe("PostgreSQL command adapters", () => {
  it("bind every value as a parameter", async () => {
    const texts: string[] = [];
    const values: unknown[][] = [];
    const db: SqlClient = {
      query: async (text, v) => {
        texts.push(text);
        values.push(v ?? []);
        return { rows: [], rowCount: 1 };
      },
    };
    const { commands, commandAudit } = createPgCommandStores(db);
    const evil = "x'); DROP TABLE command_audit; --";
    await commands.get(evil, evil);
    await commands.findByIdempotencyKey(evil, evil, evil);
    await commands.deleteBinding(evil, evil);
    await commands.clearLocation(evil, evil);
    const x = ids();
    await commands.create(command(x, 1, evil, { idempotencyKey: evil }));
    await commandAudit.append(entry(x, 1, evil, { reason: evil }));
    for (const t of texts) expect(t).not.toContain("DROP TABLE");
    expect(values.flat()).toContain(evil);
  });

  it("the audit adapter never updates or deletes", async () => {
    const texts: string[] = [];
    const db: SqlClient = {
      query: async (text) => {
        texts.push(text);
        return { rows: [], rowCount: 1 };
      },
    };
    const { commandAudit } = createPgCommandStores(db);
    await commandAudit.append(entry(ids(), 1, "OBDA1"));
    await commandAudit.listForDevice("OBDA1", 5);
    for (const t of texts) expect(t).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
  });
});

// Runs against a real TimescaleDB when OBDA_TIMESCALE_URL is set (CI starts one; see .github/workflows/ci.yml).
const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL command stores", () => {
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: timescaleUrl, max: 4 });
    end = () => pool.end();
    db = pgTransactional(pool);
    await migrate(db);
  }, 60_000);

  afterAll(async () => {
    await end?.();
  });

  storeContract("postgres", async () => {
    const stores = createPgCommandStores(db);
    return { commands: stores.commands, audit: stores.commandAudit, ...ids() };
  });

  it("the database refuses UPDATE, DELETE and TRUNCATE of the audit log", async () => {
    const x = ids();
    const d = x.device(1);
    const stores = createPgCommandStores(db);
    await stores.commandAudit.append(entry(x, 1, d));
    await expect(db.query("UPDATE command_audit SET reason = 'x' WHERE device_id = $1", [d])).rejects.toThrow(
      /append-only/,
    );
    await expect(db.query("DELETE FROM command_audit WHERE device_id = $1", [d])).rejects.toThrow(
      /append-only/,
    );
    await expect(db.query("TRUNCATE command_audit")).rejects.toThrow(/append-only/);
    expect(await stores.commandAudit.listForDevice(d, 5)).toHaveLength(1);
  });
});
