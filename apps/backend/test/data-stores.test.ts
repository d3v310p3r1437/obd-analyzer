import { bytesToHex } from "@obda/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryRepositories } from "../src/adapters/memory.js";
import { type DataStores, createPgDataStores } from "../src/adapters/postgres/core.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import type { StoredRecord } from "../src/ports/records.js";
import type { SessionRecord, ShareLinkRecord, TokenRecord, UserRecord } from "../src/ports/repositories.js";
import type { SqlClient, SqlTransactionalClient } from "../src/ports/sql.js";
import { ManualClock } from "../src/shared/clock.js";
import { createTestApp, login, randomPhone } from "./helpers.js";

/**
 * The contract of the core data ports (users, login challenges, sessions and tokens, records, share links):
 * the in-memory adapters are the reference, the PostgreSQL adapters must behave the same. Every test uses
 * fresh random ids and hashes, so the PostgreSQL run needs no TRUNCATE and can share the database with the
 * other test files running at the same time.
 */

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0, 123);
const HOUR = 3_600_000;

const id = () => crypto.randomUUID();
const hex64 = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

function user(over: Partial<UserRecord> = {}): UserRecord {
  return { id: id(), phoneKey: hex64(), phoneMasked: "+976****2233", createdAt: T0, ...over };
}

function session(userId: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: id(),
    userId,
    deviceName: "Pixel 9",
    clientKind: "app",
    createdAt: T0,
    lastUsedAt: T0,
    expiresAt: T0 + 90 * 24 * HOUR,
    revokedAt: null,
    revokeReason: null,
    ...over,
  };
}

function token(s: SessionRecord, kind: TokenRecord["kind"], over: Partial<TokenRecord> = {}): TokenRecord {
  return {
    hash: hex64(),
    kind,
    sessionId: s.id,
    userId: s.userId,
    createdAt: T0,
    expiresAt: T0 + HOUR,
    usedAt: null,
    ...over,
  };
}

function vehicle(userId: string, recordId: string, seq: number, version = 1): StoredRecord<"vehicle"> {
  return {
    userId,
    kind: "vehicle",
    id: recordId,
    version,
    seq,
    createdAt: T0,
    updatedAt: T0 + version,
    deleted: false,
    data: {
      name: "Prius",
      vinHash: hex64(),
      vinMasked: "123456",
      vinValid17: true,
      make: "Toyota",
      model: "Prius",
      year: 2012,
      profileId: null,
    },
  };
}

function link(userId: string, reportId: string, createdAt: number): ShareLinkRecord {
  return {
    id: id(),
    userId,
    reportId,
    tokenHash: hex64(),
    createdAt,
    expiresAt: createdAt + 7 * 24 * HOUR,
    revokedAt: null,
  };
}

function dataStoreContract(name: string, make: () => Promise<DataStores>) {
  describe(`data stores: ${name}`, () => {
    let s: DataStores;
    beforeEach(async () => {
      s = await make();
    });

    /** A stored user, so the PostgreSQL foreign keys of sessions, records and links are satisfied. */
    const newUser = async () => s.users.createIfAbsent(user());

    it("users: create once per phone key, read back exactly, delete", async () => {
      const u = user();
      expect(await s.users.createIfAbsent(u)).toEqual(u);
      // Same number again (a second login racing the first): the stored user wins.
      expect(await s.users.createIfAbsent(user({ phoneKey: u.phoneKey }))).toEqual(u);
      expect(await s.users.get(u.id)).toEqual(u);
      expect(await s.users.findByPhoneKey(u.phoneKey)).toEqual(u);
      expect(await s.users.findByPhoneKey(hex64())).toBeNull();
      expect(await s.users.get("not-a-uuid")).toBeNull();
      await s.users.delete(u.id);
      expect(await s.users.get(u.id)).toBeNull();
      expect(await s.users.findByPhoneKey(u.phoneKey)).toBeNull();
    });

    it("otp: put replaces, attempts and consume are atomic and bound to the challenge id", async () => {
      const phoneKey = hex64();
      const first = {
        id: id(),
        phoneKey,
        codeHash: hex64(),
        createdAt: T0,
        expiresAt: T0 + 300_000,
        attempts: 0,
      };
      await s.otpChallenges.put(first);
      expect(await s.otpChallenges.get(phoneKey)).toEqual(first);
      const second = { ...first, id: id(), codeHash: hex64(), createdAt: T0 + 60_000 };
      await s.otpChallenges.put(second);
      expect(await s.otpChallenges.get(phoneKey)).toEqual(second);

      expect(await s.otpChallenges.incrementAttempts(phoneKey, first.id)).toBeNull();
      expect(await s.otpChallenges.incrementAttempts(phoneKey, "nope")).toBeNull();
      expect(await s.otpChallenges.incrementAttempts(phoneKey, second.id)).toBe(1);
      // Concurrent wrong guesses: every one is counted, none lost.
      const counts = await Promise.all(
        [1, 2, 3, 4].map(() => s.otpChallenges.incrementAttempts(phoneKey, second.id)),
      );
      expect([...counts].sort()).toEqual([2, 3, 4, 5]);
      expect((await s.otpChallenges.get(phoneKey))?.attempts).toBe(5);

      expect(await s.otpChallenges.consume(phoneKey, first.id)).toBe(false);
      // Two correct guesses at once: exactly one wins.
      const wins = await Promise.all([
        s.otpChallenges.consume(phoneKey, second.id),
        s.otpChallenges.consume(phoneKey, second.id),
      ]);
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect(await s.otpChallenges.get(phoneKey)).toBeNull();
      expect(await s.otpChallenges.incrementAttempts(phoneKey, second.id)).toBeNull();
    });

    it("otp: delete and retention by creation time", async () => {
      // Long before any other test's challenges: a shared database must not lose a login in progress.
      const ANCIENT = Date.UTC(2001, 0, 1);
      const old = {
        id: id(),
        phoneKey: hex64(),
        codeHash: hex64(),
        createdAt: ANCIENT,
        expiresAt: ANCIENT + 1,
        attempts: 0,
      };
      const fresh = { ...old, id: id(), phoneKey: hex64(), createdAt: ANCIENT + 2 * 24 * HOUR };
      const gone = { ...old, id: id(), phoneKey: hex64() };
      for (const c of [old, fresh, gone]) await s.otpChallenges.put(c);
      await s.otpChallenges.delete(gone.phoneKey);
      expect(await s.otpChallenges.get(gone.phoneKey)).toBeNull();
      // Other tests' rows may share a PostgreSQL database: count only what this test can tell apart.
      expect(await s.otpChallenges.deleteCreatedBefore(ANCIENT + 1)).toBeGreaterThan(0);
      expect(await s.otpChallenges.get(old.phoneKey)).toBeNull();
      expect(await s.otpChallenges.get(fresh.phoneKey)).toEqual(fresh);
      await s.otpChallenges.delete(fresh.phoneKey);
    });

    it("sessions: read back exactly, list by creation, touch, revoke once", async () => {
      const u = await newUser();
      const other = await newUser();
      const later = session(u.id, { createdAt: T0 + 10, lastUsedAt: T0 + 10, deviceName: null });
      const earlier = session(u.id);
      await s.sessions.createSession(later);
      await s.sessions.createSession(earlier);
      await s.sessions.createSession(session(other.id));
      expect(await s.sessions.getSession(earlier.id)).toEqual(earlier);
      expect(await s.sessions.getSession(id())).toBeNull();
      expect(await s.sessions.getSession("not-a-uuid")).toBeNull();
      expect((await s.sessions.listSessions(u.id)).map((x) => x.id)).toEqual([earlier.id, later.id]);

      await s.sessions.touchSession(earlier.id, T0 + 500);
      await s.sessions.revokeSession(earlier.id, "logout", T0 + 600);
      await s.sessions.revokeSession(earlier.id, "logout_all", T0 + 700);
      expect(await s.sessions.getSession(earlier.id)).toEqual({
        ...earlier,
        lastUsedAt: T0 + 500,
        revokedAt: T0 + 600,
        revokeReason: "logout",
      });
    });

    it("tokens: a refresh token is used once, even when two uses race", async () => {
      const u = await newUser();
      const sess = session(u.id);
      await s.sessions.createSession(sess);
      const access = token(sess, "access");
      const refresh = token(sess, "refresh", { expiresAt: T0 + 30 * 24 * HOUR });
      await s.sessions.putToken(access);
      await s.sessions.putToken(refresh);
      expect(await s.sessions.getToken(access.hash)).toEqual(access);
      expect(await s.sessions.getToken(hex64())).toBeNull();

      const uses = await Promise.all([
        s.sessions.markTokenUsed(refresh.hash, T0 + 1),
        s.sessions.markTokenUsed(refresh.hash, T0 + 2),
      ]);
      expect(uses.filter(Boolean)).toHaveLength(1);
      expect(await s.sessions.markTokenUsed(refresh.hash, T0 + 3)).toBe(false);
      expect(await s.sessions.markTokenUsed(hex64(), T0 + 3)).toBe(false);
      const used = await s.sessions.getToken(refresh.hash);
      expect([T0 + 1, T0 + 2]).toContain(used?.usedAt);

      await s.sessions.deleteTokens(sess.id, "access");
      expect(await s.sessions.getToken(access.hash)).toBeNull();
      expect(await s.sessions.getToken(refresh.hash)).not.toBeNull();
      await s.sessions.deleteTokens(sess.id);
      expect(await s.sessions.getToken(refresh.hash)).toBeNull();
    });

    it("sessions: deleting a user's sessions and tokens leaves other users alone", async () => {
      const u = await newUser();
      const other = await newUser();
      const mine = session(u.id);
      const theirs = session(other.id);
      await s.sessions.createSession(mine);
      await s.sessions.createSession(theirs);
      const myToken = token(mine, "refresh");
      const theirToken = token(theirs, "refresh");
      await s.sessions.putToken(myToken);
      await s.sessions.putToken(theirToken);
      await s.sessions.deleteAllForUser(u.id);
      expect(await s.sessions.listSessions(u.id)).toEqual([]);
      expect(await s.sessions.getToken(myToken.hash)).toBeNull();
      expect(await s.sessions.getSession(theirs.id)).toEqual(theirs);
      expect(await s.sessions.getToken(theirToken.hash)).toEqual(theirToken);
    });

    it("records: per-user sequence numbers are strictly increasing, also under concurrency", async () => {
      const u = await newUser();
      const other = await newUser();
      expect(await s.records.nextSeq(u.id)).toBe(1);
      expect(await s.records.nextSeq(u.id)).toBe(2);
      expect(await s.records.nextSeq(other.id)).toBe(1);
      const many = await Promise.all([1, 2, 3, 4, 5].map(() => s.records.nextSeq(u.id)));
      expect([...many].sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
    });

    it("records: compare-and-set on the version, exact read back, tombstones, namespacing", async () => {
      const u = await newUser();
      const other = await newUser();
      const rid = id();
      const v1 = vehicle(u.id, rid, await s.records.nextSeq(u.id));
      expect(await s.records.compareAndSet(v1, null)).toBe(true);
      expect(await s.records.compareAndSet(v1, null)).toBe(false);
      expect(await s.records.get(u.id, "vehicle", rid)).toEqual(v1);
      // Same id under another user or kind is another record.
      expect(await s.records.get(other.id, "vehicle", rid)).toBeNull();
      expect(await s.records.get(u.id, "report", rid)).toBeNull();
      expect(await s.records.get(u.id, "vehicle", "not-a-uuid")).toBeNull();

      const v2 = { ...vehicle(u.id, rid, await s.records.nextSeq(u.id), 2), createdAt: v1.createdAt };
      expect(await s.records.compareAndSet(v2, 5)).toBe(false);
      // Two writers based on version 1: one wins.
      const v2b = { ...v2, data: { ...v2.data!, name: "Other" } };
      const wins = await Promise.all([s.records.compareAndSet(v2, 1), s.records.compareAndSet(v2b, 1)]);
      expect(wins.filter(Boolean)).toHaveLength(1);
      const stored = await s.records.get(u.id, "vehicle", rid);
      expect(stored?.version).toBe(2);

      const tomb: StoredRecord = {
        ...v2,
        version: 3,
        seq: await s.records.nextSeq(u.id),
        deleted: true,
        data: null,
      };
      expect(await s.records.compareAndSet(tomb, 2)).toBe(true);
      expect(await s.records.get(u.id, "vehicle", rid)).toEqual(tomb);
      // A tombstone still exists: create is refused.
      expect(await s.records.compareAndSet(vehicle(u.id, rid, await s.records.nextSeq(u.id)), null)).toBe(
        false,
      );
    });

    it("records: report content comes back as stored (nested JSON, key order, unicode)", async () => {
      const u = await newUser();
      const rid = id();
      const report: StoredRecord<"report"> = {
        userId: u.id,
        kind: "report",
        id: rid,
        version: 1,
        seq: await s.records.nextSeq(u.id),
        createdAt: T0,
        updatedAt: T0,
        deleted: false,
        data: {
          vehicleId: null,
          generatedAt: T0,
          title: "Оношилгоо — P0301",
          vinMasked: null,
          summary: { totalCodes: 2, worstSeverity: 3, mil: true, reportedDtcCount: null },
          content: {
            z: [1, 2.5, -3, { b: null, a: "x'); DROP TABLE users; --" }],
            a: true,
            ü: "\u0000\u2028",
          },
          sizeBytes: 123,
        },
      };
      expect(await s.records.compareAndSet(report, null)).toBe(true);
      const back = await s.records.get(u.id, "report", rid);
      expect(back).toEqual(report);
      expect(JSON.stringify(back?.data)).toBe(JSON.stringify(report.data));
    });

    it("records: list (live only) and changesSince (with tombstones), by sequence", async () => {
      const u = await newUser();
      const ids = [id(), id(), id()];
      const written: StoredRecord[] = [];
      for (const rid of ids) {
        const r = vehicle(u.id, rid, await s.records.nextSeq(u.id));
        expect(await s.records.compareAndSet(r, null)).toBe(true);
        written.push(r);
      }
      const dead: StoredRecord = {
        ...written[0]!,
        version: 2,
        seq: await s.records.nextSeq(u.id),
        deleted: true,
        data: null,
      };
      expect(await s.records.compareAndSet(dead, 1)).toBe(true);
      expect((await s.records.list(u.id, "vehicle")).map((r) => r.id)).toEqual([ids[1], ids[2]]);
      expect(await s.records.list(u.id, "report")).toEqual([]);
      const all = await s.records.changesSince(u.id, 0, 10);
      expect(all.map((r) => r.seq)).toEqual([2, 3, 4]);
      expect(all[2]).toEqual(dead);
      expect((await s.records.changesSince(u.id, 2, 1)).map((r) => r.seq)).toEqual([3]);
      expect(await s.records.changesSince(u.id, 4, 10)).toEqual([]);
    });

    it("records: deleting a user's records also restarts their sequence", async () => {
      const u = await newUser();
      const other = await newUser();
      const mine = vehicle(u.id, id(), await s.records.nextSeq(u.id));
      const theirs = vehicle(other.id, id(), await s.records.nextSeq(other.id));
      await s.records.compareAndSet(mine, null);
      await s.records.compareAndSet(theirs, null);
      await s.records.deleteAllForUser(u.id);
      expect(await s.records.changesSince(u.id, 0, 10)).toEqual([]);
      expect(await s.records.nextSeq(u.id)).toBe(1);
      expect(await s.records.get(other.id, "vehicle", theirs.id)).toEqual(theirs);
    });

    it("share links: by token hash, per report and user, revoke only one's own", async () => {
      const u = await newUser();
      const other = await newUser();
      const reportA = id();
      const reportB = id();
      const second = link(u.id, reportA, T0 + 10);
      const first = link(u.id, reportA, T0);
      const onB = link(u.id, reportB, T0 + 5);
      const theirs = link(other.id, reportA, T0);
      for (const l of [second, first, onB, theirs]) await s.shareLinks.put(l);

      expect(await s.shareLinks.getByTokenHash(first.tokenHash)).toEqual(first);
      expect(await s.shareLinks.getByTokenHash(hex64())).toBeNull();
      expect((await s.shareLinks.listForReport(u.id, reportA)).map((l) => l.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect((await s.shareLinks.listForUser(u.id)).map((l) => l.id)).toEqual([first.id, onB.id, second.id]);

      expect(await s.shareLinks.revoke(other.id, first.id, T0 + 100)).toBe(false);
      expect(await s.shareLinks.revoke(u.id, first.id, T0 + 100)).toBe(true);
      expect(await s.shareLinks.revoke(u.id, first.id, T0 + 200)).toBe(true);
      expect((await s.shareLinks.getByTokenHash(first.tokenHash))?.revokedAt).toBe(T0 + 100);

      await s.shareLinks.revokeAllForReport(u.id, reportA, T0 + 300);
      expect((await s.shareLinks.listForReport(u.id, reportA)).map((l) => l.revokedAt)).toEqual([
        T0 + 100,
        T0 + 300,
      ]);
      expect((await s.shareLinks.getByTokenHash(onB.tokenHash))?.revokedAt).toBeNull();
      expect((await s.shareLinks.getByTokenHash(theirs.tokenHash))?.revokedAt).toBeNull();

      await s.shareLinks.deleteAllForUser(u.id);
      expect(await s.shareLinks.listForUser(u.id)).toEqual([]);
      expect(await s.shareLinks.listForUser(other.id)).toEqual([theirs]);
    });

    // Long ago (year 2000), so a purge on a database shared with other tests touches only these rows.
    const OLD = Date.UTC(2000, 0, 1);
    const DAY = 24 * HOUR;

    it("sessions: the client kind is kept; retention deletes ended sessions with their tokens", async () => {
      const u = await newUser();
      const web = session(u.id, {
        clientKind: "web",
        createdAt: OLD,
        lastUsedAt: OLD,
        expiresAt: OLD + 90 * DAY,
      });
      const revoked = session(u.id, {
        createdAt: OLD,
        lastUsedAt: OLD,
        expiresAt: OLD + 90 * DAY,
        revokedAt: OLD + DAY,
        revokeReason: "logout",
      });
      const ended = session(u.id, { createdAt: OLD, lastUsedAt: OLD, expiresAt: OLD + 2 * DAY });
      for (const x of [web, revoked, ended]) await s.sessions.createSession(x);
      expect((await s.sessions.getSession(web.id))?.clientKind).toBe("web");
      expect((await s.sessions.getSession(ended.id))?.clientKind).toBe("app");
      const t = token(revoked, "refresh", { createdAt: OLD, expiresAt: OLD + DAY });
      await s.sessions.putToken(t);

      expect((await s.sessions.purgeEndedBefore(OLD + 3 * DAY)).sort()).toEqual(
        [revoked.id, ended.id].sort(),
      );
      expect(await s.sessions.getToken(t.hash)).toBeNull();
      expect((await s.sessions.listSessions(u.id)).map((x) => x.id)).toEqual([web.id]);
      expect(await s.sessions.purgeEndedBefore(OLD + 3 * DAY)).toEqual([]);
    });

    it("share links: retention deletes links expired or revoked before the cutoff", async () => {
      const u = await newUser();
      const report = id();
      const expired = { ...link(u.id, report, OLD), expiresAt: OLD + DAY };
      const revoked = { ...link(u.id, report, OLD), expiresAt: OLD + 30 * DAY, revokedAt: OLD + DAY };
      const live = { ...link(u.id, report, OLD), expiresAt: OLD + 30 * DAY };
      for (const l of [expired, revoked, live]) await s.shareLinks.put(l);
      expect(await s.shareLinks.deleteEndedBefore(OLD + 2 * DAY)).toBe(2);
      expect((await s.shareLinks.listForUser(u.id)).map((l) => l.id)).toEqual([live.id]);
    });
  });
}

dataStoreContract("memory", async () => createMemoryRepositories(new ManualClock()));

describe("PostgreSQL data adapters (no database)", () => {
  function recordingDb() {
    const log: { text: string; values: unknown[]; tx: boolean }[] = [];
    const client = (tx: boolean): SqlClient => ({
      query: async (text, values) => {
        log.push({ text, values: values ?? [], tx });
        return { rows: [], rowCount: 0 };
      },
    });
    const db: SqlTransactionalClient = { ...client(false), transaction: (fn) => fn(client(true)) };
    return { db, log };
  }

  it("bind every value as a parameter", async () => {
    const { db, log } = recordingDb();
    const s = createPgDataStores(db);
    const evil = "x'); DROP TABLE users; --";
    await s.users.findByPhoneKey(evil);
    await s.otpChallenges.get(evil);
    await s.otpChallenges.delete(evil);
    await s.sessions.getToken(evil);
    await s.sessions.markTokenUsed(evil, T0);
    await s.shareLinks.getByTokenHash(evil);
    for (const l of log) expect(l.text).not.toContain("DROP TABLE");
    expect(log.map((l) => l.values[0])).toEqual(Array(log.length).fill(evil));
  });

  it("answer 'not found' for ids that are not UUIDs without asking the database", async () => {
    const { db, log } = recordingDb();
    const s = createPgDataStores(db);
    expect(await s.users.get("1 OR 1=1")).toBeNull();
    expect(await s.sessions.getSession("abc")).toBeNull();
    expect(await s.sessions.listSessions("abc")).toEqual([]);
    expect(await s.records.get("abc", "vehicle", id())).toBeNull();
    expect(await s.records.changesSince("abc", 0, 10)).toEqual([]);
    expect(await s.shareLinks.revoke(id(), "abc", T0)).toBe(false);
    expect(await s.otpChallenges.consume(hex64(), "abc")).toBe(false);
    expect(log).toEqual([]);
  });

  it("delete a user's sessions and records each in one transaction", async () => {
    const { db, log } = recordingDb();
    const s = createPgDataStores(db);
    const u = id();
    await s.sessions.deleteAllForUser(u);
    await s.records.deleteAllForUser(u);
    expect(log.map((l) => [l.tx, l.text.split(" WHERE")[0]])).toEqual([
      [true, "DELETE FROM auth_tokens"],
      [true, "DELETE FROM sessions"],
      [true, "DELETE FROM user_records"],
      [true, "DELETE FROM user_record_seq"],
    ]);
  });

  it("store record data as JSON text (not as a PostgreSQL array)", async () => {
    const { db, log } = recordingDb();
    const s = createPgDataStores(db);
    const r = vehicle(id(), id(), 1);
    await s.records.compareAndSet(r, null);
    expect(log[0]?.values[8]).toBe(JSON.stringify(r.data));
    expect(log[0]?.text).toContain("$9::json");
  });
});

// Runs against a real database when OBDA_TIMESCALE_URL is set (CI starts one; see .github/workflows/ci.yml).
const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL data stores", () => {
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

  dataStoreContract("postgres", async () => createPgDataStores(db));

  const countFor = async (table: string, userId: string) => {
    // Table names are constants of this test, never input.
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [userId]);
    return (rows[0] as { n: number }).n;
  };

  it("refuses plain phone numbers, codes and tokens at the database (only hashes fit)", async () => {
    const s = createPgDataStores(db);
    await expect(s.users.createIfAbsent(user({ phoneKey: "+97699112233" }))).rejects.toThrow();
    await expect(s.users.createIfAbsent(user({ phoneMasked: "+97699112233" }))).rejects.toThrow();
    const u = await s.users.createIfAbsent(user());
    const sess = session(u.id);
    await s.sessions.createSession(sess);
    await expect(s.sessions.putToken(token(sess, "access", { hash: "at_plain-token" }))).rejects.toThrow();
    await expect(
      s.otpChallenges.put({
        id: id(),
        phoneKey: hex64(),
        codeHash: "123456",
        createdAt: T0,
        expiresAt: T0 + 1,
        attempts: 0,
      }),
    ).rejects.toThrow();
  });

  it("serves the services end to end: login, refresh rotation and reuse, records, links, export, erasure", async () => {
    const app = createTestApp({}, { dataStores: createPgDataStores(db) });
    const phone = randomPhone();
    const a = await login(app, phone, "phone");
    expect(app.repos.users.count()).toBe(0); // the in-memory user store is not used

    // Nothing secret is stored in plain form.
    const stored = JSON.stringify([
      (await db.query("SELECT * FROM users WHERE id = $1", [a.userId])).rows,
      (await db.query("SELECT * FROM auth_tokens WHERE user_id = $1", [a.userId])).rows,
    ]);
    expect(stored).not.toContain(phone.slice(4));
    expect(stored).not.toContain(a.tokens.accessToken);
    expect(stored).not.toContain(a.tokens.refreshToken);

    // Rotation, then reuse of the old refresh token revokes the session.
    const rotated = await app.services.sessions.refresh(a.tokens.refreshToken);
    await expect(app.services.sessions.refresh(a.tokens.refreshToken)).rejects.toMatchObject({
      code: "refresh_token_reused",
    });
    await expect(app.services.sessions.authenticate(rotated.accessToken)).rejects.toMatchObject({
      code: "invalid_token",
    });

    const b = await login(app, phone, "tablet");
    expect(b.userId).toBe(a.userId);
    const car = await app.services.vehicles.create(a.userId, { name: "Prius", vin: "JTDKB20U093123456" });
    const report = await app.services.reports.create(a.userId, {
      vehicleId: car.id,
      generatedAt: T0,
      title: "Scan",
      vinMasked: null,
      summary: { totalCodes: 0, worstSeverity: null, mil: false, reportedDtcCount: 0 },
      content: { sections: [] },
    });
    const shared = await app.services.reports.createShareLink(a.userId, report.id, {});
    expect((await app.services.reports.getShared(shared.token)).report.title).toBe("Scan");

    const exported = await app.services.privacy.exportData(a.userId);
    expect(exported.records.map((r) => r.id).sort()).toEqual([car.id, report.id].sort());
    expect(exported.shareLinks.map((l) => l.id)).toEqual([shared.id]);
    expect(exported.sessions).toHaveLength(2);
    expect(JSON.stringify(exported)).not.toContain("JTDKB20U093123456");

    await app.services.privacy.deleteAccount(a.userId);
    for (const table of ["sessions", "auth_tokens", "user_records", "user_record_seq", "share_links"]) {
      expect(await countFor(table, a.userId)).toBe(0);
    }
    const { rows } = await db.query("SELECT count(*)::int AS n FROM users WHERE id = $1", [a.userId]);
    expect(rows[0]).toEqual({ n: 0 });
  }, 30_000);

  it("deleting a user cascades to everything they own, even without the service", async () => {
    const s = createPgDataStores(db);
    const u = await s.users.createIfAbsent(user());
    const sess = session(u.id);
    await s.sessions.createSession(sess);
    await s.sessions.putToken(token(sess, "refresh"));
    await s.records.compareAndSet(vehicle(u.id, id(), await s.records.nextSeq(u.id)), null);
    await s.shareLinks.put(link(u.id, id(), T0));
    await s.users.delete(u.id);
    for (const table of ["sessions", "auth_tokens", "user_records", "user_record_seq", "share_links"]) {
      expect(await countFor(table, u.id)).toBe(0);
    }
  });
});
