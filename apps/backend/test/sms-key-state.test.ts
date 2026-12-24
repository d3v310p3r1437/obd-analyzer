import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySmsKeyStateStore } from "../src/adapters/memory-sms-key-state.js";
import { createPgKidSyncStores } from "../src/adapters/postgres/kid-sync.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import { PgSmsKeyStateStore } from "../src/adapters/postgres/sms-key-state.js";
import { type SmsKeyStateStore, keyGen } from "../src/ports/sms-key-state.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";

/**
 * The contract of the SMS key state store (command-protocol.md §2 `gen`, §9.2 `ctr_floor`): the in-memory
 * adapter is the reference, the PostgreSQL one must behave the same. Ids are random per test.
 */

const T0 = Date.UTC(2026, 11, 24, 9, 0, 0, 250);
const device = () => `OBDA${crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
const subject = () => crypto.randomUUID();

function contract(name: string, make: () => SmsKeyStateStore) {
  describe(`SMS key state store: ${name}`, () => {
    it("starts at generation 0 without a row", async () => {
      const store = make();
      const d = device();
      const u = subject();
      expect(await store.get(d, u)).toBeNull();
      expect(await keyGen(store, d, u)).toBe(0);
      expect(await keyGen(undefined, d, u)).toBe(0);
      expect(await store.listForDevice(d)).toEqual([]);
    });

    it("records the grant floor of the current generation, never lowering it", async () => {
      const store = make();
      const d = device();
      const u = subject();
      expect(await store.noteGrant(d, u, 0, 1_766_000_000, T0)).toBe(true);
      expect(await store.noteGrant(d, u, 0, 1_765_000_000, T0 + 1)).toBe(true);
      expect(await store.get(d, u)).toEqual({
        deviceId: d,
        subject: u,
        gen: 0,
        ctrFloor: 1_766_000_000,
        updatedAt: T0 + 1,
      });
      // A grant of a generation that is not (or no longer) current is refused.
      expect(await store.noteGrant(d, u, 1, 1_767_000_000, T0 + 2)).toBe(false);
      expect((await store.get(d, u))?.ctrFloor).toBe(1_766_000_000);
    });

    it("bumps the generation atomically and starts its floor at 0", async () => {
      const store = make();
      const d = device();
      const u = subject();
      const other = subject();
      await store.noteGrant(d, u, 0, 1_766_000_000, T0);
      expect(await store.bumpGen(d, u, T0 + 1)).toEqual({
        deviceId: d,
        subject: u,
        gen: 1,
        ctrFloor: 0,
        updatedAt: T0 + 1,
      });
      expect(await store.noteGrant(d, u, 0, 1_766_000_100, T0 + 2)).toBe(false); // the old key's grant
      expect(await store.noteGrant(d, u, 1, 1_766_000_200, T0 + 3)).toBe(true);
      const both = await Promise.all([store.bumpGen(d, other, T0 + 4), store.bumpGen(d, other, T0 + 4)]);
      expect(both.map((s) => s.gen).sort()).toEqual([1, 2]);
      const list = await store.listForDevice(d);
      expect(list.map((s) => [s.subject === u ? "u" : "other", s.gen, s.ctrFloor]).sort()).toEqual([
        ["other", 2, 0],
        ["u", 1, 1_766_000_200],
      ]);
      expect(await store.listForDevice(device())).toEqual([]);
    });
  });
}

contract("memory", () => new MemorySmsKeyStateStore());

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL SMS key state store", () => {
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

  contract("postgres", () => new PgSmsKeyStateStore(db));

  it("lets the kid sync audit name the SMS key triggers", async () => {
    const { audit } = createPgKidSyncStores(db);
    const d = device();
    for (const trigger of ["sms_key_issued", "sms_key_lost"] as const) {
      await audit.append({
        id: crypto.randomUUID(),
        at: T0,
        event: "sent",
        deviceId: d,
        tableVersion: 1_766_394_000,
        activeKids: 1,
        revokedKids: 1,
        trigger,
        reason: null,
        signerKeyId: "0123456789abcdef",
      });
    }
    expect((await audit.listForDevice(d, 5)).map((e) => e.trigger)).toEqual([
      "sms_key_lost",
      "sms_key_issued",
    ]);
  });

  it("refuses a generation above u32", async () => {
    const store = new PgSmsKeyStateStore(db);
    const d = device();
    const u = subject();
    await db.query(
      "INSERT INTO sms_key_state (device_id, subject, gen, ctr_floor, updated_at) VALUES ($1, $2, 4294967295, 0, now())",
      [d, u],
    );
    await expect(store.bumpGen(d, u, T0)).rejects.toThrow();
  });
});
