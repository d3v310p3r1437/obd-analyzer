import { MemoryAccessAuditStore, MemoryAccessStore } from "./memory-access.js";
import { MemoryOrgAuditStore, MemoryOrgStore } from "./memory-orgs.js";
import type { RecordKind, StoredRecord } from "../ports/records.js";
import type {
  OtpChallenge,
  OtpChallengeRepository,
  RateLimitResult,
  RateLimiter,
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
} from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { MemoryCommandAuditStore, MemoryCommandStore } from "./memory-commands.js";
import { MemoryAlertStore, MemoryDeviceRepository, MemoryTelemetryStore } from "./memory-devices.js";

/**
 * In-memory adapters for tests and local development ONLY: data is lost on restart and limits are per
 * process. Production refuses to start with them (src/config.ts). Values are deep-copied on the way in
 * and out so callers cannot mutate stored state, as with a real database.
 */

const copy = <T>(value: T): T => structuredClone(value);

export class MemoryUserRepository implements UserRepository {
  private readonly byId = new Map<string, UserRecord>();

  async get(id: string): Promise<UserRecord | null> {
    const user = this.byId.get(id);
    return user ? copy(user) : null;
  }

  async findByPhoneKey(phoneKey: string): Promise<UserRecord | null> {
    for (const user of this.byId.values()) if (user.phoneKey === phoneKey) return copy(user);
    return null;
  }

  async createIfAbsent(user: UserRecord): Promise<UserRecord> {
    const existing = await this.findByPhoneKey(user.phoneKey);
    if (existing) return existing;
    this.byId.set(user.id, copy(user));
    return copy(user);
  }

  async delete(id: string): Promise<void> {
    this.byId.delete(id);
  }

  /** Test helper. */
  count(): number {
    return this.byId.size;
  }
}

export class MemoryOtpChallengeRepository implements OtpChallengeRepository {
  private readonly byPhone = new Map<string, OtpChallenge>();

  async get(phoneKey: string): Promise<OtpChallenge | null> {
    const ch = this.byPhone.get(phoneKey);
    return ch ? copy(ch) : null;
  }

  async put(challenge: OtpChallenge): Promise<void> {
    this.byPhone.set(challenge.phoneKey, copy(challenge));
  }

  async incrementAttempts(phoneKey: string, challengeId: string): Promise<number | null> {
    const ch = this.byPhone.get(phoneKey);
    if (!ch || ch.id !== challengeId) return null;
    ch.attempts += 1;
    return ch.attempts;
  }

  async consume(phoneKey: string, challengeId: string): Promise<boolean> {
    const ch = this.byPhone.get(phoneKey);
    if (!ch || ch.id !== challengeId) return false;
    this.byPhone.delete(phoneKey);
    return true;
  }

  async delete(phoneKey: string): Promise<void> {
    this.byPhone.delete(phoneKey);
  }

  async deleteCreatedBefore(cutoff: number): Promise<number> {
    let deleted = 0;
    for (const [phoneKey, ch] of this.byPhone) {
      if (ch.createdAt < cutoff) {
        this.byPhone.delete(phoneKey);
        deleted += 1;
      }
    }
    return deleted;
  }

  /** Test helper: everything that is stored, to assert that no plain code is kept. */
  dump(): OtpChallenge[] {
    return [...this.byPhone.values()].map(copy);
  }
}

export class MemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly tokens = new Map<string, TokenRecord>();

  async createSession(session: SessionRecord): Promise<void> {
    this.sessions.set(session.id, copy(session));
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    const s = this.sessions.get(id);
    return s ? copy(s) : null;
  }

  async listSessions(userId: string): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .filter((s) => s.userId === userId)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(copy);
  }

  async touchSession(id: string, at: number): Promise<void> {
    const s = this.sessions.get(id);
    if (s) s.lastUsedAt = at;
  }

  async revokeSession(id: string, reason: string, at: number): Promise<void> {
    const s = this.sessions.get(id);
    if (s && s.revokedAt === null) {
      s.revokedAt = at;
      s.revokeReason = reason;
    }
  }

  async putToken(token: TokenRecord): Promise<void> {
    this.tokens.set(token.hash, copy(token));
  }

  async getToken(hash: string): Promise<TokenRecord | null> {
    const t = this.tokens.get(hash);
    return t ? copy(t) : null;
  }

  async markTokenUsed(hash: string, at: number): Promise<boolean> {
    const t = this.tokens.get(hash);
    if (!t || t.usedAt !== null) return false;
    t.usedAt = at;
    return true;
  }

  async deleteTokens(sessionId: string, kind?: TokenKind): Promise<void> {
    for (const [hash, t] of this.tokens) {
      if (t.sessionId === sessionId && (kind === undefined || t.kind === kind)) this.tokens.delete(hash);
    }
  }

  async deleteAllForUser(userId: string): Promise<void> {
    for (const [id, s] of this.sessions) if (s.userId === userId) this.sessions.delete(id);
    for (const [hash, t] of this.tokens) if (t.userId === userId) this.tokens.delete(hash);
  }

  async purgeEndedBefore(cutoff: number): Promise<string[]> {
    const ids: string[] = [];
    for (const [id, s] of this.sessions) {
      if ((s.revokedAt !== null && s.revokedAt < cutoff) || s.expiresAt < cutoff) {
        this.sessions.delete(id);
        ids.push(id);
      }
    }
    const gone = new Set(ids);
    for (const [hash, t] of this.tokens) if (gone.has(t.sessionId)) this.tokens.delete(hash);
    return ids;
  }

  /** Test helper. */
  dumpTokens(): TokenRecord[] {
    return [...this.tokens.values()].map(copy);
  }
}

const recordKey = (userId: string, kind: RecordKind, id: string) => `${userId}\u0000${kind}\u0000${id}`;

export class MemoryRecordRepository implements RecordRepository {
  private readonly records = new Map<string, StoredRecord>();
  private readonly seqByUser = new Map<string, number>();

  async get<K extends RecordKind>(userId: string, kind: K, id: string): Promise<StoredRecord<K> | null> {
    const r = this.records.get(recordKey(userId, kind, id));
    return r ? (copy(r) as StoredRecord<K>) : null;
  }

  async compareAndSet(next: StoredRecord, expectedVersion: number | null): Promise<boolean> {
    const key = recordKey(next.userId, next.kind, next.id);
    const current = this.records.get(key);
    if ((current?.version ?? null) !== expectedVersion) return false;
    this.records.set(key, copy(next));
    return true;
  }

  async list<K extends RecordKind>(userId: string, kind: K): Promise<StoredRecord<K>[]> {
    const out: StoredRecord<K>[] = [];
    for (const r of this.records.values()) {
      if (r.userId === userId && r.kind === kind && !r.deleted) out.push(copy(r) as StoredRecord<K>);
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  async changesSince(userId: string, afterSeq: number, limit: number): Promise<StoredRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.userId === userId && r.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map(copy);
  }

  async nextSeq(userId: string): Promise<number> {
    const next = (this.seqByUser.get(userId) ?? 0) + 1;
    this.seqByUser.set(userId, next);
    return next;
  }

  async deleteAllForUser(userId: string): Promise<void> {
    for (const [key, r] of this.records) if (r.userId === userId) this.records.delete(key);
    this.seqByUser.delete(userId);
  }

  /** Test helper: every stored record of every user. */
  dump(): StoredRecord[] {
    return [...this.records.values()].map(copy);
  }
}

export class MemoryShareLinkRepository implements ShareLinkRepository {
  private readonly links = new Map<string, ShareLinkRecord>();

  async put(link: ShareLinkRecord): Promise<void> {
    this.links.set(link.id, copy(link));
  }

  async getByTokenHash(tokenHash: string): Promise<ShareLinkRecord | null> {
    for (const l of this.links.values()) if (l.tokenHash === tokenHash) return copy(l);
    return null;
  }

  async listForReport(userId: string, reportId: string): Promise<ShareLinkRecord[]> {
    return [...this.links.values()]
      .filter((l) => l.userId === userId && l.reportId === reportId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(copy);
  }

  async listForUser(userId: string): Promise<ShareLinkRecord[]> {
    return [...this.links.values()]
      .filter((l) => l.userId === userId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(copy);
  }

  async revoke(userId: string, id: string, at: number): Promise<boolean> {
    const l = this.links.get(id);
    if (!l || l.userId !== userId) return false;
    l.revokedAt ??= at;
    return true;
  }

  async revokeAllForReport(userId: string, reportId: string, at: number): Promise<void> {
    for (const l of this.links.values()) {
      if (l.userId === userId && l.reportId === reportId) l.revokedAt ??= at;
    }
  }

  async deleteAllForUser(userId: string): Promise<void> {
    for (const [id, l] of this.links) if (l.userId === userId) this.links.delete(id);
  }

  async deleteEndedBefore(cutoff: number): Promise<number> {
    let n = 0;
    for (const [id, l] of this.links) {
      if (l.expiresAt < cutoff || (l.revokedAt !== null && l.revokedAt < cutoff)) {
        this.links.delete(id);
        n++;
      }
    }
    return n;
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number; windowMs: number }>();

  constructor(private readonly clock: Clock) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = this.clock.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= windowMs) {
      w = { start: now, count: 0, windowMs };
      this.windows.set(key, w);
    }
    if (w.count >= limit) return { allowed: false, retryAfterMs: w.start + windowMs - now, hits: limit + 1 };
    w.count += 1;
    return { allowed: true, retryAfterMs: 0, hits: w.count };
  }

  async refund(key: string): Promise<void> {
    const w = this.windows.get(key);
    if (w && this.clock.now() - w.start < w.windowMs && w.count > 0) w.count -= 1;
  }

  /** Windows are kept with their own length: one that has ended is dropped. */
  async purgeExpired(): Promise<number> {
    const now = this.clock.now();
    let dropped = 0;
    for (const [key, w] of this.windows) {
      if (now - w.start >= w.windowMs) {
        this.windows.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }
}

export interface MemoryRepositories extends Repositories {
  users: MemoryUserRepository;
  otpChallenges: MemoryOtpChallengeRepository;
  sessions: MemorySessionRepository;
  records: MemoryRecordRepository;
  shareLinks: MemoryShareLinkRepository;
  rateLimiter: MemoryRateLimiter;
  devices: MemoryDeviceRepository;
  telemetry: MemoryTelemetryStore;
  alerts: MemoryAlertStore;
  commands: MemoryCommandStore;
  commandAudit: MemoryCommandAuditStore;
  access: MemoryAccessStore;
  accessAudit: MemoryAccessAuditStore;
  orgs: MemoryOrgStore;
  orgAudit: MemoryOrgAuditStore;
}

export function createMemoryRepositories(clock: Clock): MemoryRepositories {
  return {
    users: new MemoryUserRepository(),
    otpChallenges: new MemoryOtpChallengeRepository(),
    sessions: new MemorySessionRepository(),
    records: new MemoryRecordRepository(),
    shareLinks: new MemoryShareLinkRepository(),
    rateLimiter: new MemoryRateLimiter(clock),
    devices: new MemoryDeviceRepository(),
    telemetry: new MemoryTelemetryStore(),
    alerts: new MemoryAlertStore(),
    commands: new MemoryCommandStore(),
    commandAudit: new MemoryCommandAuditStore(),
    access: new MemoryAccessStore(),
    accessAudit: new MemoryAccessAuditStore(),
    orgs: new MemoryOrgStore(),
    orgAudit: new MemoryOrgAuditStore(),
  };
}
