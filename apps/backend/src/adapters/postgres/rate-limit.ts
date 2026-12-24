import { z } from "zod";
import type { RateLimitResult, RateLimiter } from "../../ports/repositories.js";
import type { SqlClient } from "../../ports/sql.js";
import type { Clock } from "../../shared/clock.js";
import { keyedHash } from "../../shared/crypto.js";
import { msSchema, toTs } from "./devices.js";

/**
 * Rate limit windows shared by every instance (migration `008_rate_limits`, DATA_STORE=postgres): one row
 * per limit key and fixed window, the same rule as the in-memory limiter. The key is stored as an HMAC
 * only (keys hold client IP addresses and user or device ids), so the table tells nothing on its own.
 * Rows whose window has ended are deleted by the retention job. Same text as `sql/008_rate_limits.sql`.
 */
export const RATE_LIMITS_SQL = `CREATE TABLE IF NOT EXISTS rate_limits (
  key_hash text COLLATE "C" PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  window_end timestamptz NOT NULL,
  hits integer NOT NULL CHECK (hits >= 1)
);

CREATE INDEX IF NOT EXISTS rate_limits_window_end ON rate_limits (window_end);
`;

const hitRow = z.object({ hits: z.coerce.number().int(), window_end: msSchema });

export class PgRateLimiter implements RateLimiter {
  /** `key`: the server's rate limit HMAC key (`ServerKeys.rateLimit`). */
  constructor(
    private readonly db: SqlClient,
    private readonly key: Uint8Array,
    private readonly clock: Clock,
  ) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = this.clock.now();
    // One atomic statement: a new or ended window starts at 1; otherwise +1, kept at limit + 1 at most
    // (a refused hit changes nothing but must not overflow). Allowed while hits <= limit.
    const { rows } = await this.db.query(
      `INSERT INTO rate_limits AS r (key_hash, window_end, hits) VALUES ($1, ${toTs(3)}, 1)
       ON CONFLICT (key_hash) DO UPDATE SET
         window_end = CASE WHEN r.window_end <= ${toTs(2)} THEN EXCLUDED.window_end ELSE r.window_end END,
         hits = CASE WHEN r.window_end <= ${toTs(2)} THEN 1 ELSE LEAST(r.hits + 1, $4::int + 1) END
       RETURNING hits, (extract(epoch FROM window_end) * 1000)::bigint AS window_end`,
      [keyedHash(this.key, "rate-limit", key), now, now + windowMs, Math.max(0, Math.min(limit, 2 ** 30))],
    );
    const row = hitRow.parse(rows[0]);
    if (row.hits <= limit) return { allowed: true, retryAfterMs: 0, hits: row.hits };
    return { allowed: false, retryAfterMs: Math.max(0, row.window_end - now), hits: row.hits };
  }

  async refund(key: string): Promise<void> {
    // One statement: the last hit of a window removes its row (hits stays >= 1), any other is decremented.
    await this.db.query(
      `WITH last_hit AS (
         DELETE FROM rate_limits WHERE key_hash = $1 AND hits = 1 AND window_end > ${toTs(2)} RETURNING 1
       )
       UPDATE rate_limits SET hits = hits - 1 WHERE key_hash = $1 AND hits > 1 AND window_end > ${toTs(2)}`,
      [keyedHash(this.key, "rate-limit", key), this.clock.now()],
    );
  }

  async purgeExpired(): Promise<number> {
    const result = await this.db.query(`DELETE FROM rate_limits WHERE window_end <= ${toTs(1)}`, [
      this.clock.now(),
    ]);
    return result.rowCount ?? 0;
  }
}
