import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryKidSyncAuditStore, MemoryKidSyncStore } from "../src/adapters/memory-kid-sync.js";
import { createPgKidSyncStores } from "../src/adapters/postgres/kid-sync.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import type {
  KidSyncAuditEntry,
  KidSyncAuditStore,
  KidSyncState,
  KidSyncStore,
} from "../src/ports/kid-sync.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";

/**
 * The contract of the kid sync stores (command-protocol.md §9): the in-memory adapters are the reference,
 * the PostgreSQL ones must behave the same. Device ids are random per test so runs can share a database.
 */

const T0 = Date.UTC(2026, 11, 22, 9, 0, 0, 250);
const device = () => `OBDA${crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;

function state(deviceId: string, over: Partial<KidSyncState> = {}): KidSyncState {
  return {
    deviceId,
    version: 1_766_394_000,
    entries: [
      { epoch: 1, kid: "a1b2c3d4", revoked: false, role: "owner", user_id: crypto.randomUUID() },
      { epoch: 2, kid: "zz00yy11", revoked: true, role: "driver", user_id: crypto.randomUUID() },
    ],
    deviceVersion: 0,
    ackedVersion: 0,
    sentAt: null,
    sendCount: 0,
    lastAck: null,
    updatedAt: T0,
    rev: 1,
    ...over,
  };
}

function audit(deviceId: string, over: Partial<KidSyncAuditEntry> = {}): KidSyncAuditEntry {
  return {
    id: crypto.randomUUID(),
    at: T0,
    event: "sent",
    deviceId,
    tableVersion: 1_766_394_000,
    activeKids: 1,
    revokedKids: 1,
    trigger: "claim",
    reason: null,
    signerKeyId: "0123456789abcdef",
    ...over,
  };
}

function contract(name: string, make: () => { store: KidSyncStore; audit: KidSyncAuditStore }) {
  describe(`kid sync stores: ${name}`, () => {
    it("creates once, reads back exactly, and compares-and-sets on rev", async () => {
      const { store } = make();
      const id = device();
      expect(await store.get(id)).toBeNull();
      const first = state(id);
      expect(await store.compareAndSet(first, null)).toBe(true);
      expect(await store.compareAndSet(state(id), null)).toBe(false);
      expect(await store.get(id)).toEqual(first);

      const sent = { ...first, sentAt: T0 + 5, sendCount: 1, updatedAt: T0 + 5, rev: 2 };
      expect(await store.compareAndSet(sent, 1)).toBe(true);
      expect(await store.compareAndSet({ ...sent, rev: 3 }, 1)).toBe(false);
      const acked = {
        ...sent,
        ackedVersion: sent.version,
        deviceVersion: sent.version,
        lastAck: "APPLIED",
        rev: 3,
      };
      expect(await store.compareAndSet(acked, 2)).toBe(true);
      expect(await store.get(id)).toEqual(acked);
    });

    it("keeps the audit log per device, newest first", async () => {
      const { audit: log } = make();
      const id = device();
      const other = device();
      await log.append(audit(id, { event: "sent", at: T0 }));
      await log.append(audit(other));
      await log.append(audit(id, { event: "rejected", reason: "EXPIRED", at: T0 + 1, trigger: "ack" }));
      const list = await log.listForDevice(id, 10);
      expect(list.map((e) => e.event)).toEqual(["rejected", "sent"]);
      expect(list[0]).toMatchObject({ reason: "EXPIRED", trigger: "ack", at: T0 + 1 });
      expect(await log.listForDevice(id, 1)).toHaveLength(1);
    });
  });
}

contract("memory", () => ({ store: new MemoryKidSyncStore(), audit: new MemoryKidSyncAuditStore() }));

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL kid sync stores", () => {
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: timescaleUrl, max: 8 });
    end = () => pool.end();
    db = pgTransactional(pool);
    await migrate(db);
  }, 60_000);

  afterAll(async () => {
    await end?.();
  });

  contract("postgres", () => createPgKidSyncStores(db));

  it("refuses an SMS phone number in the stored table", async () => {
    const { store } = createPgKidSyncStores(db);
    const id = device();
    const withPhone = state(id, {
      entries: [
        { epoch: 1, kid: "a1b2c3d4", revoked: false, role: "owner", user_id: "u1", sms_to: "+97699112233" },
      ],
    });
    await expect(store.compareAndSet(withPhone, null)).rejects.toThrow();
  });

  it("keeps the audit log append-only", async () => {
    const { audit: log } = createPgKidSyncStores(db);
    const id = device();
    await log.append(audit(id));
    await expect(
      db.query("UPDATE kid_sync_audit SET reason = 'x' WHERE device_id = $1", [id]),
    ).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM kid_sync_audit WHERE device_id = $1", [id])).rejects.toThrow(
      /append-only/,
    );
  });

  it("lets one of two concurrent first writes win", async () => {
    const { store } = createPgKidSyncStores(db);
    const id = device();
    const results = await Promise.all([
      store.compareAndSet(state(id), null),
      store.compareAndSet(state(id), null),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
