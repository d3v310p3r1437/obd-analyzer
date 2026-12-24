import { z } from "zod";
import { PgAccessAuditStore, PgAccessStore } from "./access.js";
import { PgOrgAuditStore, PgOrgStore } from "./orgs.js";
import { RECORD_KINDS, type RecordKind, type StoredRecord } from "../../ports/records.js";
import type {
  OtpChallenge,
  OtpChallengeRepository,
  RecordRepository,
  Repositories,
  SessionRecord,
  SessionRepository,
  ShareLinkRecord,
  ShareLinkRepository,
  TokenKind,
  TokenRecord,
  UserRecord,
  UserRepository,
} from "../../ports/repositories.js";
import type { SqlClient, SqlTransactionalClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * PostgreSQL adapters of the core data ports (DATA_STORE=postgres): users, login challenges, sessions and
 * tokens, synchronised records and share links. Tables come from migration `004_core_stores`
 * (src/adapters/postgres/migrations.ts). Same rules as the device adapters:
 * - every value is a bound parameter; SQL text is built only from constants;
 * - times are epoch milliseconds in the ports and `timestamptz` in the tables;
 * - rows are checked with zod on the way out.
 * Each method is one statement (atomic on its own) unless it says otherwise; the race-sensitive ones
 * (OTP attempts, consume, refresh-token use, record compare-and-set, sequence numbers) are conditional
 * single statements, so two instances behave like the single-process memory adapter.
 *
 * Ids that are not UUIDs cannot be in a `uuid` column: lookups with one answer "not found" without asking
 * the database (as the memory adapter would), instead of failing with a type error.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string) => UUID.test(s);

const msOrNull = msSchema.nullable();
/** `pg` returns bigint as a string. */
const bigintSchema = z.coerce
  .number()
  .int()
  .refine((n) => Number.isSafeInteger(n), "not a safe integer");

const rowCount = (r: { rowCount?: number | null }) => r.rowCount ?? 0;

// --- users ------------------------------------------------------------------------------------------------

const USER_SELECT = `SELECT id, phone_key, phone_masked, ${fromTs("created_at")} FROM users`;

const userRow = z.object({
  id: z.string(),
  phone_key: z.string(),
  phone_masked: z.string(),
  created_at: msSchema,
});

function toUser(raw: unknown): UserRecord {
  const r = userRow.parse(raw);
  return { id: r.id, phoneKey: r.phone_key, phoneMasked: r.phone_masked, createdAt: r.created_at };
}

export class PgUserRepository implements UserRepository {
  constructor(private readonly db: SqlClient) {}

  async get(id: string): Promise<UserRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${USER_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toUser(rows[0]);
  }

  async findByPhoneKey(phoneKey: string): Promise<UserRecord | null> {
    const { rows } = await this.db.query(`${USER_SELECT} WHERE phone_key = $1`, [phoneKey]);
    return rows[0] === undefined ? null : toUser(rows[0]);
  }

  async createIfAbsent(user: UserRecord): Promise<UserRecord> {
    // Two logins of a new number at once: the unique phone_key lets one insert win; the other reads it.
    const inserted = await this.db.query(
      `INSERT INTO users (id, phone_key, phone_masked, created_at) VALUES ($1, $2, $3, ${toTs(4)})
       ON CONFLICT (phone_key) DO NOTHING`,
      [user.id, user.phoneKey, user.phoneMasked, user.createdAt],
    );
    if (rowCount(inserted) === 1) return { ...user };
    const existing = await this.findByPhoneKey(user.phoneKey);
    if (existing === null) throw new Error("user insert conflicted but no user has the phone key");
    return existing;
  }

  /**
   * Deletes the user; the database deletes their sessions, tokens, records and share links with it
   * (ON DELETE CASCADE). Fails while a device is still bound to them (`devices_user_fk`).
   */
  async delete(id: string): Promise<void> {
    if (!isUuid(id)) return;
    await this.db.query("DELETE FROM users WHERE id = $1", [id]);
  }
}

// --- OTP challenges ---------------------------------------------------------------------------------------

const OTP_SELECT = `SELECT id, phone_key, code_hash, ${fromTs("created_at")}, ${fromTs("expires_at")}, attempts
  FROM otp_challenges`;

const otpRow = z.object({
  id: z.string(),
  phone_key: z.string(),
  code_hash: z.string(),
  created_at: msSchema,
  expires_at: msSchema,
  attempts: z.number().int(),
});

function toOtp(raw: unknown): OtpChallenge {
  const r = otpRow.parse(raw);
  return {
    id: r.id,
    phoneKey: r.phone_key,
    codeHash: r.code_hash,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    attempts: r.attempts,
  };
}

export class PgOtpChallengeRepository implements OtpChallengeRepository {
  constructor(private readonly db: SqlClient) {}

  async get(phoneKey: string): Promise<OtpChallenge | null> {
    const { rows } = await this.db.query(`${OTP_SELECT} WHERE phone_key = $1`, [phoneKey]);
    return rows[0] === undefined ? null : toOtp(rows[0]);
  }

  async put(challenge: OtpChallenge): Promise<void> {
    await this.db.query(
      `INSERT INTO otp_challenges (phone_key, id, code_hash, created_at, expires_at, attempts)
       VALUES ($1, $2, $3, ${toTs(4)}, ${toTs(5)}, $6)
       ON CONFLICT (phone_key) DO UPDATE SET id = EXCLUDED.id, code_hash = EXCLUDED.code_hash,
         created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, attempts = EXCLUDED.attempts`,
      [
        challenge.phoneKey,
        challenge.id,
        challenge.codeHash,
        challenge.createdAt,
        challenge.expiresAt,
        challenge.attempts,
      ],
    );
  }

  async incrementAttempts(phoneKey: string, challengeId: string): Promise<number | null> {
    if (!isUuid(challengeId)) return null;
    // One statement: concurrent wrong guesses each add one (the row lock serialises them).
    const { rows } = await this.db.query(
      `UPDATE otp_challenges SET attempts = attempts + 1 WHERE phone_key = $1 AND id = $2 RETURNING attempts`,
      [phoneKey, challengeId],
    );
    return rows[0] === undefined ? null : z.object({ attempts: z.number().int() }).parse(rows[0]).attempts;
  }

  async consume(phoneKey: string, challengeId: string): Promise<boolean> {
    if (!isUuid(challengeId)) return false;
    // Only the first of two concurrent correct guesses deletes the row; the other sees 0 rows.
    const result = await this.db.query("DELETE FROM otp_challenges WHERE phone_key = $1 AND id = $2", [
      phoneKey,
      challengeId,
    ]);
    return rowCount(result) === 1;
  }

  async delete(phoneKey: string): Promise<void> {
    await this.db.query("DELETE FROM otp_challenges WHERE phone_key = $1", [phoneKey]);
  }

  async deleteCreatedBefore(cutoff: number): Promise<number> {
    const result = await this.db.query(`DELETE FROM otp_challenges WHERE created_at < ${toTs(1)}`, [cutoff]);
    return rowCount(result);
  }
}

// --- sessions and tokens ------------------------------------------------------------------------------------

const SESSION_SELECT = `SELECT id, user_id, device_name, client_kind, ${fromTs("created_at")},
  ${fromTs("last_used_at")}, ${fromTs("expires_at")}, ${fromTs("revoked_at")}, revoke_reason FROM sessions`;

const sessionRow = z.object({
  id: z.string(),
  user_id: z.string(),
  device_name: z.string().nullable(),
  client_kind: z.enum(["app", "web"]),
  created_at: msSchema,
  last_used_at: msSchema,
  expires_at: msSchema,
  revoked_at: msOrNull,
  revoke_reason: z.string().nullable(),
});

function toSession(raw: unknown): SessionRecord {
  const r = sessionRow.parse(raw);
  return {
    id: r.id,
    userId: r.user_id,
    deviceName: r.device_name,
    clientKind: r.client_kind,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    revokeReason: r.revoke_reason,
  };
}

const TOKEN_KINDS = ["access", "refresh"] as const satisfies readonly TokenKind[];

const TOKEN_SELECT = `SELECT hash, kind, session_id, user_id, ${fromTs("created_at")}, ${fromTs("expires_at")},
  ${fromTs("used_at")} FROM auth_tokens`;

const tokenRow = z.object({
  hash: z.string(),
  kind: z.enum(TOKEN_KINDS),
  session_id: z.string(),
  user_id: z.string(),
  created_at: msSchema,
  expires_at: msSchema,
  used_at: msOrNull,
});

function toToken(raw: unknown): TokenRecord {
  const r = tokenRow.parse(raw);
  return {
    hash: r.hash,
    kind: r.kind,
    sessionId: r.session_id,
    userId: r.user_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at,
  };
}

export class PgSessionRepository implements SessionRepository {
  constructor(private readonly db: SqlTransactionalClient) {}

  async createSession(s: SessionRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO sessions (id, user_id, device_name, created_at, last_used_at, expires_at, revoked_at,
         revoke_reason, client_kind)
       VALUES ($1, $2, $3, ${toTs(4)}, ${toTs(5)}, ${toTs(6)}, ${toTs(7)}, $8, $9)`,
      [
        s.id,
        s.userId,
        s.deviceName,
        s.createdAt,
        s.lastUsedAt,
        s.expiresAt,
        s.revokedAt,
        s.revokeReason,
        s.clientKind,
      ],
    );
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${SESSION_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toSession(rows[0]);
  }

  async listSessions(userId: string): Promise<SessionRecord[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(`${SESSION_SELECT} WHERE user_id = $1 ORDER BY created_at, id`, [
      userId,
    ]);
    return rows.map(toSession);
  }

  async touchSession(id: string, at: number): Promise<void> {
    if (!isUuid(id)) return;
    await this.db.query(`UPDATE sessions SET last_used_at = ${toTs(2)} WHERE id = $1`, [id, at]);
  }

  async revokeSession(id: string, reason: string, at: number): Promise<void> {
    if (!isUuid(id)) return;
    // The first revocation (time and reason) is kept.
    await this.db.query(
      `UPDATE sessions SET revoked_at = ${toTs(3)}, revoke_reason = $2 WHERE id = $1 AND revoked_at IS NULL`,
      [id, reason, at],
    );
  }

  async putToken(t: TokenRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO auth_tokens (hash, kind, session_id, user_id, created_at, expires_at, used_at)
       VALUES ($1, $2, $3, $4, ${toTs(5)}, ${toTs(6)}, ${toTs(7)})
       ON CONFLICT (hash) DO UPDATE SET kind = EXCLUDED.kind, session_id = EXCLUDED.session_id,
         user_id = EXCLUDED.user_id, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at,
         used_at = EXCLUDED.used_at`,
      [t.hash, t.kind, t.sessionId, t.userId, t.createdAt, t.expiresAt, t.usedAt],
    );
  }

  async getToken(hash: string): Promise<TokenRecord | null> {
    const { rows } = await this.db.query(`${TOKEN_SELECT} WHERE hash = $1`, [hash]);
    return rows[0] === undefined ? null : toToken(rows[0]);
  }

  async markTokenUsed(hash: string, at: number): Promise<boolean> {
    // Refresh rotation: of two concurrent uses of one token only the first sets used_at; the second sees
    // 0 rows and the session service treats it as reuse.
    const result = await this.db.query(
      `UPDATE auth_tokens SET used_at = ${toTs(2)} WHERE hash = $1 AND used_at IS NULL`,
      [hash, at],
    );
    return rowCount(result) === 1;
  }

  async deleteTokens(sessionId: string, kind?: TokenKind): Promise<void> {
    if (!isUuid(sessionId)) return;
    await this.db.query("DELETE FROM auth_tokens WHERE session_id = $1 AND ($2::text IS NULL OR kind = $2)", [
      sessionId,
      kind ?? null,
    ]);
  }

  /** One transaction: the user's tokens and sessions go together. */
  async deleteAllForUser(userId: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM auth_tokens WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
    });
  }

  /** Tokens and step-up keys and challenges go with the session (ON DELETE CASCADE). */
  async purgeEndedBefore(cutoff: number): Promise<string[]> {
    const { rows } = await this.db.query(
      `DELETE FROM sessions WHERE revoked_at < ${toTs(1)} OR expires_at < ${toTs(1)} RETURNING id`,
      [cutoff],
    );
    return rows.map((r) => z.object({ id: z.string() }).parse(r).id);
  }
}

// --- records ----------------------------------------------------------------------------------------------

const RECORD_SELECT = `SELECT user_id, kind, id, version, seq, ${fromTs("created_at")}, ${fromTs("updated_at")},
  deleted, data FROM user_records`;

const recordRow = z.object({
  user_id: z.string(),
  kind: z.enum(RECORD_KINDS),
  id: z.string(),
  version: z.number().int(),
  seq: bigintSchema,
  created_at: msSchema,
  updated_at: msSchema,
  deleted: z.boolean(),
  // `json` keeps the text as written, so key order comes back as stored. The content was checked by the
  // service's schemas on the way in; here only that it is JSON.
  data: z.json().nullable(),
});

function toRecord(raw: unknown): StoredRecord {
  const r = recordRow.parse(raw);
  const data: unknown = r.data;
  return {
    userId: r.user_id,
    kind: r.kind,
    id: r.id,
    version: r.version,
    seq: r.seq,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deleted: r.deleted,
    data: data as StoredRecord["data"],
  };
}

/** Records are user-namespaced, so every query filters by user_id first (port contract). */
export class PgRecordRepository implements RecordRepository {
  constructor(private readonly db: SqlTransactionalClient) {}

  async get<K extends RecordKind>(userId: string, kind: K, id: string): Promise<StoredRecord<K> | null> {
    if (!isUuid(userId) || !isUuid(id)) return null;
    const { rows } = await this.db.query(`${RECORD_SELECT} WHERE user_id = $1 AND kind = $2 AND id = $3`, [
      userId,
      kind,
      id,
    ]);
    return rows[0] === undefined ? null : (toRecord(rows[0]) as StoredRecord<K>);
  }

  async compareAndSet(next: StoredRecord, expectedVersion: number | null): Promise<boolean> {
    const values = [
      next.userId,
      next.kind,
      next.id,
      next.version,
      next.seq,
      next.createdAt,
      next.updatedAt,
      next.deleted,
      next.data === null ? null : JSON.stringify(next.data),
    ];
    if (expectedVersion === null) {
      // Create: only when no row (not even a tombstone) exists.
      const result = await this.db.query(
        `INSERT INTO user_records (user_id, kind, id, version, seq, created_at, updated_at, deleted, data)
         VALUES ($1, $2, $3, $4, $5, ${toTs(6)}, ${toTs(7)}, $8, $9::json)
         ON CONFLICT (user_id, kind, id) DO NOTHING`,
        values,
      );
      return rowCount(result) === 1;
    }
    const result = await this.db.query(
      `UPDATE user_records SET version = $4, seq = $5, created_at = ${toTs(6)}, updated_at = ${toTs(7)},
         deleted = $8, data = $9::json
       WHERE user_id = $1 AND kind = $2 AND id = $3 AND version = $10`,
      [...values, expectedVersion],
    );
    return rowCount(result) === 1;
  }

  async list<K extends RecordKind>(userId: string, kind: K): Promise<StoredRecord<K>[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(
      `${RECORD_SELECT} WHERE user_id = $1 AND kind = $2 AND NOT deleted ORDER BY seq`,
      [userId, kind],
    );
    return rows.map((r) => toRecord(r) as StoredRecord<K>);
  }

  async changesSince(userId: string, afterSeq: number, limit: number): Promise<StoredRecord[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(
      `${RECORD_SELECT} WHERE user_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [userId, afterSeq, limit],
    );
    return rows.map(toRecord);
  }

  async nextSeq(userId: string): Promise<number> {
    // One statement: concurrent writers of one user get distinct, increasing numbers.
    const { rows } = await this.db.query(
      `INSERT INTO user_record_seq (user_id, last_seq) VALUES ($1, 1)
       ON CONFLICT (user_id) DO UPDATE SET last_seq = user_record_seq.last_seq + 1
       RETURNING last_seq`,
      [userId],
    );
    return z.object({ last_seq: bigintSchema }).parse(rows[0]).last_seq;
  }

  /** One transaction: records (with tombstones) and the sequence counter go together. */
  async deleteAllForUser(userId: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM user_records WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM user_record_seq WHERE user_id = $1", [userId]);
    });
  }
}

// --- share links ------------------------------------------------------------------------------------------

const LINK_SELECT = `SELECT id, user_id, report_id, token_hash, ${fromTs("created_at")}, ${fromTs("expires_at")},
  ${fromTs("revoked_at")} FROM share_links`;

const linkRow = z.object({
  id: z.string(),
  user_id: z.string(),
  report_id: z.string(),
  token_hash: z.string(),
  created_at: msSchema,
  expires_at: msSchema,
  revoked_at: msOrNull,
});

function toLink(raw: unknown): ShareLinkRecord {
  const r = linkRow.parse(raw);
  return {
    id: r.id,
    userId: r.user_id,
    reportId: r.report_id,
    tokenHash: r.token_hash,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
  };
}

export class PgShareLinkRepository implements ShareLinkRepository {
  constructor(private readonly db: SqlClient) {}

  async put(l: ShareLinkRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO share_links (id, user_id, report_id, token_hash, created_at, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, ${toTs(5)}, ${toTs(6)}, ${toTs(7)})
       ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, report_id = EXCLUDED.report_id,
         token_hash = EXCLUDED.token_hash, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at,
         revoked_at = EXCLUDED.revoked_at`,
      [l.id, l.userId, l.reportId, l.tokenHash, l.createdAt, l.expiresAt, l.revokedAt],
    );
  }

  async getByTokenHash(tokenHash: string): Promise<ShareLinkRecord | null> {
    const { rows } = await this.db.query(`${LINK_SELECT} WHERE token_hash = $1`, [tokenHash]);
    return rows[0] === undefined ? null : toLink(rows[0]);
  }

  async listForReport(userId: string, reportId: string): Promise<ShareLinkRecord[]> {
    if (!isUuid(userId) || !isUuid(reportId)) return [];
    const { rows } = await this.db.query(
      `${LINK_SELECT} WHERE user_id = $1 AND report_id = $2 ORDER BY created_at, id`,
      [userId, reportId],
    );
    return rows.map(toLink);
  }

  async listForUser(userId: string): Promise<ShareLinkRecord[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(`${LINK_SELECT} WHERE user_id = $1 ORDER BY created_at, id`, [
      userId,
    ]);
    return rows.map(toLink);
  }

  async revoke(userId: string, id: string, at: number): Promise<boolean> {
    if (!isUuid(userId) || !isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE share_links SET revoked_at = COALESCE(revoked_at, ${toTs(3)}) WHERE user_id = $1 AND id = $2`,
      [userId, id, at],
    );
    return rowCount(result) === 1;
  }

  async revokeAllForReport(userId: string, reportId: string, at: number): Promise<void> {
    if (!isUuid(userId) || !isUuid(reportId)) return;
    await this.db.query(
      `UPDATE share_links SET revoked_at = ${toTs(3)}
       WHERE user_id = $1 AND report_id = $2 AND revoked_at IS NULL`,
      [userId, reportId, at],
    );
  }

  async deleteAllForUser(userId: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.db.query("DELETE FROM share_links WHERE user_id = $1", [userId]);
  }

  async deleteEndedBefore(cutoff: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM share_links WHERE expires_at < ${toTs(1)} OR revoked_at < ${toTs(1)}`,
      [cutoff],
    );
    return rowCount(result);
  }
}

/** The ports that follow DATA_STORE. The rate limiter stays in process memory (see README). */
export type DataStores = Pick<
  Repositories,
  | "users"
  | "otpChallenges"
  | "sessions"
  | "records"
  | "shareLinks"
  | "access"
  | "accessAudit"
  | "orgs"
  | "orgAudit"
>;

export function createPgDataStores(db: SqlTransactionalClient): DataStores {
  return {
    users: new PgUserRepository(db),
    otpChallenges: new PgOtpChallengeRepository(db),
    sessions: new PgSessionRepository(db),
    records: new PgRecordRepository(db),
    shareLinks: new PgShareLinkRepository(db),
    access: new PgAccessStore(db),
    accessAudit: new PgAccessAuditStore(db),
    orgs: new PgOrgStore(db),
    orgAudit: new PgOrgAuditStore(db),
  };
}
