import type { AccessAuditStore, AccessStore } from "./access.js";
import type { OrgAuditStore, OrgStore } from "./orgs.js";
import type { CommandAuditStore, CommandStore } from "./commands.js";
import type { AlertStore, DeviceRepository, TelemetryStore } from "./devices.js";
import type { RecordKind, StoredRecord } from "./records.js";

/**
 * Storage ports. The in-memory adapters (src/adapters/memory.ts) implement them for tests and local
 * development, the PostgreSQL adapters (src/adapters/postgres/, DATA_STORE=postgres) for production; both
 * pass the same contract tests (test/data-stores.test.ts). Every method that can race takes the expected
 * state and is atomic.
 */

export interface UserRecord {
  id: string;
  /** HMAC of the E.164 phone number with a server key; the lookup key. The plain number is not stored. */
  phoneKey: string;
  /** For display, e.g. "+976****2233". */
  phoneMasked: string;
  createdAt: number;
}

export interface UserRepository {
  get(id: string): Promise<UserRecord | null>;
  findByPhoneKey(phoneKey: string): Promise<UserRecord | null>;
  /** Inserts `user` unless a user with the same phoneKey exists; returns the stored user either way. */
  createIfAbsent(user: UserRecord): Promise<UserRecord>;
  delete(id: string): Promise<void>;
}

export interface OtpChallenge {
  id: string;
  phoneKey: string;
  /** HMAC(otp key, phoneKey, id, code). The code itself is never stored. */
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

export interface OtpChallengeRepository {
  get(phoneKey: string): Promise<OtpChallenge | null>;
  /** Replaces any previous challenge for the same phone. */
  put(challenge: OtpChallenge): Promise<void>;
  /** Atomically adds one attempt; returns the new count, or null if this challenge no longer exists. */
  incrementAttempts(phoneKey: string, challengeId: string): Promise<number | null>;
  /** Atomically removes the challenge if it is still `challengeId`; true only for the first caller. */
  consume(phoneKey: string, challengeId: string): Promise<boolean>;
  delete(phoneKey: string): Promise<void>;
  /** Retention: deletes challenges created before `cutoff` (epoch ms); returns how many. */
  deleteCreatedBefore(cutoff: number): Promise<number>;
}

/**
 * What kind of client signed in: the phone app, or the web/PWA build (a browser keeps its tokens and step-up
 * key in sessionStorage and has no server-checked user presence yet). Set once at sign-in.
 */
export type SessionClientKind = "app" | "web";

export interface SessionRecord {
  /** Also the refresh-token family id. */
  id: string;
  userId: string;
  deviceName: string | null;
  clientKind: SessionClientKind;
  createdAt: number;
  lastUsedAt: number;
  /** Absolute end of the session; refresh cannot extend past it. */
  expiresAt: number;
  revokedAt: number | null;
  revokeReason: string | null;
}

export type TokenKind = "access" | "refresh";

export interface TokenRecord {
  /** HMAC(token key, kind, token). The token itself is never stored. */
  hash: string;
  kind: TokenKind;
  sessionId: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  /** Refresh tokens: when it was rotated. A second use means the token leaked. */
  usedAt: number | null;
}

export interface SessionRepository {
  createSession(session: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | null>;
  listSessions(userId: string): Promise<SessionRecord[]>;
  touchSession(id: string, at: number): Promise<void>;
  revokeSession(id: string, reason: string, at: number): Promise<void>;
  putToken(token: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | null>;
  /** Atomically sets usedAt if it is still null; false if the token was already used (or is gone). */
  markTokenUsed(hash: string, at: number): Promise<boolean>;
  /** Deletes tokens of a session; only those of `kind` when given. */
  deleteTokens(sessionId: string, kind?: TokenKind): Promise<void>;
  /** Removes every session and token of the user. */
  deleteAllForUser(userId: string): Promise<void>;
  /**
   * Retention: deletes sessions that were revoked, or ended, before `cutoff` (epoch ms), with their tokens.
   * Returns the ids of the deleted sessions (their step-up keys go too).
   */
  purgeEndedBefore(cutoff: number): Promise<string[]>;
}

export interface RecordRepository {
  get<K extends RecordKind>(userId: string, kind: K, id: string): Promise<StoredRecord<K> | null>;
  /**
   * Stores `next` only if the stored version is still `expectedVersion` (null = the record must not exist).
   * Returns false when another writer got there first.
   */
  compareAndSet(next: StoredRecord, expectedVersion: number | null): Promise<boolean>;
  /** Live (not deleted) records of one kind. */
  list<K extends RecordKind>(userId: string, kind: K): Promise<StoredRecord<K>[]>;
  /** Records (including tombstones) with seq > afterSeq, ascending, at most `limit`. */
  changesSince(userId: string, afterSeq: number, limit: number): Promise<StoredRecord[]>;
  /** Allocates the next per-user change sequence number (strictly increasing). */
  nextSeq(userId: string): Promise<number>;
  deleteAllForUser(userId: string): Promise<void>;
}

export interface ShareLinkRecord {
  id: string;
  userId: string;
  reportId: string;
  /** HMAC(share key, token). The token itself is never stored. */
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface ShareLinkRepository {
  put(link: ShareLinkRecord): Promise<void>;
  getByTokenHash(tokenHash: string): Promise<ShareLinkRecord | null>;
  listForReport(userId: string, reportId: string): Promise<ShareLinkRecord[]>;
  listForUser(userId: string): Promise<ShareLinkRecord[]>;
  /** Revokes one link of the user; false if the user has no such link. */
  revoke(userId: string, id: string, at: number): Promise<boolean>;
  revokeAllForReport(userId: string, reportId: string, at: number): Promise<void>;
  deleteAllForUser(userId: string): Promise<void>;
  /** Retention: deletes links that expired or were revoked before `cutoff` (epoch ms); returns how many. */
  deleteEndedBefore(cutoff: number): Promise<number>;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Hits counted in the current window, this one included (capped at limit + 1). */
  hits?: number;
  /** When not allowed: how long until the window resets. */
  retryAfterMs: number;
}

/** Fixed-window counter. Production needs a shared store (Redis, PLAN §4.1) when running >1 instance. */
export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  /**
   * Gives back one allowed hit of the key's current window (a request that a later limit refused, so it
   * never ran). Nothing when the window has ended or holds no hits.
   */
  refund(key: string): Promise<void>;
  /** Drops windows that have ended (retention job). Returns how many. */
  purgeExpired(): Promise<number>;
}

export interface Repositories {
  users: UserRepository;
  otpChallenges: OtpChallengeRepository;
  sessions: SessionRepository;
  records: RecordRepository;
  shareLinks: ShareLinkRepository;
  rateLimiter: RateLimiter;
  devices: DeviceRepository;
  telemetry: TelemetryStore;
  alerts: AlertStore;
  commands: CommandStore;
  commandAudit: CommandAuditStore;
  access: AccessStore;
  accessAudit: AccessAuditStore;
  orgs: OrgStore;
  orgAudit: OrgAuditStore;
}
