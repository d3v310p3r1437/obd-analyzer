import type { AuthPolicy } from "../config.js";
import type {
  SessionClientKind,
  SessionRecord,
  SessionRepository,
  TokenKind,
} from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, keyedHash, randomToken, randomUuid } from "../shared/crypto.js";
import { ApiError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

export const ACCESS_TOKEN_FORMAT = /^at_[A-Za-z0-9_-]{43}$/;
export const REFRESH_TOKEN_FORMAT = /^rt_[A-Za-z0-9_-]{43}$/;

export interface SessionServiceDeps {
  sessions: SessionRepository;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: AuthPolicy;
}

export interface TokenPair {
  sessionId: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
}

export interface AuthContext {
  userId: string;
  sessionId: string;
  /** Set by `authenticate`; absent only in tests that build a context by hand (treated as the phone app). */
  clientKind?: SessionClientKind;
}

export interface SessionView {
  id: string;
  deviceName: string | null;
  clientKind: SessionClientKind;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

/**
 * Opaque bearer tokens. Access tokens are short-lived; refresh tokens rotate on every use and form a
 * family per session. Presenting an already-rotated refresh token means it was copied: the whole family
 * (session) is revoked. Only HMACs of tokens are stored.
 */
export class SessionService {
  constructor(private readonly deps: SessionServiceDeps) {}

  /** `clientKind` is fixed for the life of the session (a web session never becomes an app session). */
  async issue(
    userId: string,
    deviceName: string | null,
    clientKind: SessionClientKind = "app",
  ): Promise<TokenPair> {
    const now = this.deps.clock.now();
    const session: SessionRecord = {
      id: randomUuid(),
      userId,
      deviceName,
      clientKind,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now + this.deps.policy.sessionMaxAgeMs,
      revokedAt: null,
      revokeReason: null,
    };
    await this.deps.sessions.createSession(session);
    this.deps.logger.info("session created", { sessionId: session.id, userId, clientKind });
    return this.issueTokens(session, now);
  }

  async authenticate(accessToken: string): Promise<AuthContext> {
    if (!ACCESS_TOKEN_FORMAT.test(accessToken)) throw invalidToken();
    const now = this.deps.clock.now();
    const token = await this.deps.sessions.getToken(this.hash("access", accessToken));
    if (!token || token.kind !== "access" || token.expiresAt <= now) throw invalidToken();
    const session = await this.deps.sessions.getSession(token.sessionId);
    if (
      !session ||
      session.revokedAt !== null ||
      session.expiresAt <= now ||
      session.userId !== token.userId
    ) {
      throw invalidToken();
    }
    return { userId: session.userId, sessionId: session.id, clientKind: session.clientKind };
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    if (!REFRESH_TOKEN_FORMAT.test(refreshToken)) throw invalidToken();
    const { sessions, clock, logger } = this.deps;
    const now = clock.now();
    const hash = this.hash("refresh", refreshToken);
    const token = await sessions.getToken(hash);
    if (!token || token.kind !== "refresh") throw invalidToken();
    const session = await sessions.getSession(token.sessionId);
    if (!session || session.revokedAt !== null) throw invalidToken();

    const reused = async () => {
      await this.revoke(session.id, "refresh_token_reuse", now);
      logger.warn("refresh token reuse detected; session revoked", { sessionId: session.id });
      return new ApiError(401, "refresh_token_reused");
    };
    if (token.usedAt !== null) throw await reused();
    if (token.expiresAt <= now || session.expiresAt <= now) throw invalidToken();
    // Two concurrent refreshes with the same token: only one may win; the other is treated as reuse.
    if (!(await sessions.markTokenUsed(hash, now))) throw await reused();

    // The previous access token stops working once it has been refreshed.
    await sessions.deleteTokens(session.id, "access");
    await sessions.touchSession(session.id, now);
    return this.issueTokens(session, now);
  }

  async logout(sessionId: string): Promise<void> {
    await this.revoke(sessionId, "logout", this.deps.clock.now());
  }

  async logoutAll(userId: string): Promise<void> {
    const now = this.deps.clock.now();
    for (const s of await this.deps.sessions.listSessions(userId)) {
      if (s.revokedAt === null) await this.revoke(s.id, "logout_all", now);
    }
  }

  async list(userId: string): Promise<SessionView[]> {
    const sessions = await this.deps.sessions.listSessions(userId);
    return sessions.map((s) => ({
      id: s.id,
      deviceName: s.deviceName,
      clientKind: s.clientKind,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      expiresAt: s.expiresAt,
      revokedAt: s.revokedAt,
    }));
  }

  /**
   * Retention: sessions revoked or ended more than `graceMs` ago go, with their tokens (used refresh tokens
   * included: a token that old can no longer be presented anyway). Returns the deleted session ids.
   */
  async purgeEnded(graceMs: number): Promise<string[]> {
    const ids = await this.deps.sessions.purgeEndedBefore(this.deps.clock.now() - graceMs);
    if (ids.length > 0) this.deps.logger.info("session retention", { deleted: ids.length });
    return ids;
  }

  private async revoke(sessionId: string, reason: string, at: number): Promise<void> {
    await this.deps.sessions.revokeSession(sessionId, reason, at);
    // Used refresh tokens are kept until the session record goes, so later reuse is still recognised;
    // live tokens of a revoked session are useless but deleted anyway.
    await this.deps.sessions.deleteTokens(sessionId, "access");
  }

  private async issueTokens(session: SessionRecord, now: number): Promise<TokenPair> {
    const { policy, sessions } = this.deps;
    const accessToken = randomToken("at");
    const refreshToken = randomToken("rt");
    const accessTokenExpiresAt = Math.min(now + policy.accessTokenTtlMs, session.expiresAt);
    const refreshTokenExpiresAt = Math.min(now + policy.refreshTokenTtlMs, session.expiresAt);
    await sessions.putToken({
      hash: this.hash("access", accessToken),
      kind: "access",
      sessionId: session.id,
      userId: session.userId,
      createdAt: now,
      expiresAt: accessTokenExpiresAt,
      usedAt: null,
    });
    await sessions.putToken({
      hash: this.hash("refresh", refreshToken),
      kind: "refresh",
      sessionId: session.id,
      userId: session.userId,
      createdAt: now,
      expiresAt: refreshTokenExpiresAt,
      usedAt: null,
    });
    return { sessionId: session.id, accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt };
  }

  private hash(kind: TokenKind, token: string): string {
    return keyedHash(this.deps.keys.token, kind, token);
  }
}

function invalidToken(): ApiError {
  return new ApiError(401, "invalid_token");
}
