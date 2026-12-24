import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryRateLimiter } from "../src/adapters/memory.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import { PgRateLimiter } from "../src/adapters/postgres/rate-limit.js";
import type { RateLimiter } from "../src/ports/repositories.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";
import { ManualClock } from "../src/shared/clock.js";
import { deriveServerKeys } from "../src/shared/crypto.js";

/**
 * The rate limiter contract: the in-memory limiter is the reference; the PostgreSQL one (shared by every
 * instance) must answer the same. Keys are random per test so runs can share a database.
 */

const T0 = Date.UTC(2026, 11, 22, 8, 0, 0, 500);
const MINUTE = 60_000;
const key = (name: string) => `${name}:${crypto.randomUUID()}`;

function limiterContract(name: string, make: (clock: ManualClock) => RateLimiter) {
  describe(`rate limiter: ${name}`, () => {
    it("allows up to the limit in a window, then says when the window ends", async () => {
      const clock = new ManualClock(T0);
      const l = make(clock);
      const k = key("otp-send:ip:203.0.113.9");
      for (let i = 0; i < 3; i++)
        expect(await l.hit(k, 3, MINUTE)).toEqual({ allowed: true, retryAfterMs: 0, hits: i + 1 });
      clock.advance(20_000);
      expect(await l.hit(k, 3, MINUTE)).toEqual({ allowed: false, retryAfterMs: 40_000, hits: 4 });
      // Refused hits do not move the window (and the count stays at limit + 1).
      expect(await l.hit(k, 3, MINUTE)).toEqual({ allowed: false, retryAfterMs: 40_000, hits: 4 });
      clock.advance(40_000);
      expect((await l.hit(k, 3, MINUTE)).allowed).toBe(true);
    });

    it("keeps keys apart and refuses everything with a limit of 0", async () => {
      const clock = new ManualClock(T0);
      const l = make(clock);
      const a = key("cmd:user");
      const b = key("cmd:user");
      expect((await l.hit(a, 1, MINUTE)).allowed).toBe(true);
      expect((await l.hit(a, 1, MINUTE)).allowed).toBe(false);
      expect((await l.hit(b, 1, MINUTE)).allowed).toBe(true);
      expect((await l.hit(key("none"), 0, MINUTE)).allowed).toBe(false);
    });

    it("gives back an allowed hit of the current window only", async () => {
      const clock = new ManualClock(T0);
      const l = make(clock);
      const k = key("cmd:dev:guests");
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(true);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(true);
      await l.refund(k);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(true);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(false);
      // The last hit of a window can be given back too.
      const single = key("single");
      expect((await l.hit(single, 1, MINUTE)).allowed).toBe(true);
      await l.refund(single);
      expect((await l.hit(single, 1, MINUTE)).allowed).toBe(true);
      // Nothing to give back: no window, or one that has ended.
      await l.refund(key("never"));
      clock.advance(MINUTE);
      await l.refund(k);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(true);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(true);
      expect((await l.hit(k, 2, MINUTE)).allowed).toBe(false);
    });

    it("drops ended windows", async () => {
      const clock = new ManualClock(T0);
      const l = make(clock);
      const short = key("short");
      const long = key("long");
      await l.hit(short, 5, MINUTE);
      await l.hit(long, 1, 60 * MINUTE);
      clock.advance(2 * MINUTE);
      expect(await l.purgeExpired()).toBeGreaterThanOrEqual(1);
      // The long window still holds.
      expect((await l.hit(long, 1, 60 * MINUTE)).allowed).toBe(false);
      expect((await l.hit(short, 1, MINUTE)).allowed).toBe(true);
    });
  });
}

limiterContract("memory", (clock) => new MemoryRateLimiter(clock));

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("PostgreSQL rate limiter", () => {
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;
  const keys = deriveServerKeys(new TextEncoder().encode("rate-limit-test-secret-0123456789abcdef"));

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

  limiterContract("postgres", (clock) => new PgRateLimiter(db, keys.rateLimit, clock));

  it("is shared: two instances count against the same window", async () => {
    const clock = new ManualClock(T0);
    const a = new PgRateLimiter(db, keys.rateLimit, clock);
    const b = new PgRateLimiter(db, keys.rateLimit, clock);
    const k = key("org-invite");
    expect((await a.hit(k, 2, MINUTE)).allowed).toBe(true);
    expect((await b.hit(k, 2, MINUTE)).allowed).toBe(true);
    expect((await a.hit(k, 2, MINUTE)).allowed).toBe(false);
  });

  it("counts concurrent hits exactly", async () => {
    const clock = new ManualClock(T0);
    const l = new PgRateLimiter(db, keys.rateLimit, clock);
    const k = key("burst");
    const results = await Promise.all(Array.from({ length: 20 }, () => l.hit(k, 5, MINUTE)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("stores only an HMAC of the key, never the IP or id itself", async () => {
    const clock = new ManualClock(T0);
    const ip = `198.51.100.${Math.floor(Math.random() * 250)}`;
    const k = `otp-send:ip:${ip}:${crypto.randomUUID()}`;
    await new PgRateLimiter(db, keys.rateLimit, clock).hit(k, 5, MINUTE);
    const { rows } = await db.query("SELECT key_hash FROM rate_limits WHERE key_hash LIKE '%' || $1 || '%'", [
      ip,
    ]);
    expect(rows).toEqual([]);
    await expect(
      db.query("INSERT INTO rate_limits (key_hash, window_end, hits) VALUES ($1, now(), 1)", [k]),
    ).rejects.toThrow();
  });
});
