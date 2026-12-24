/**
 * Storage of the server-checked step-up (auth/step-up-service.ts). In-memory adapter for development and
 * tests (adapters/memory-step-up.ts), PostgreSQL for production (adapters/postgres/step-up.ts, migration
 * `005_step_up`). Both pass the same contract tests (test/step-up.test.ts).
 */

/** The P-256 public key a session enrolled at sign-in (with the OTP it had just received). */
export interface StepUpKeyRecord {
  sessionId: string;
  userId: string;
  /** Uncompressed SEC1 point (65 bytes) in base64url (87 characters). */
  publicKey: string;
  createdAt: number;
}

/** One single-use challenge, bound to a session and a purpose (`cmd:<device>:<COMMAND>`, `smskey:<device>`). */
export interface StepUpChallengeRecord {
  /** Random UUID. */
  id: string;
  sessionId: string;
  userId: string;
  purpose: string;
  /** 32 random bytes, base64url. Not secret: only the session key can sign it. */
  nonce: string;
  createdAt: number;
  expiresAt: number;
}

export interface StepUpStore {
  /** Stores the key of a session; a second enrollment of the same session replaces it. */
  putKey(key: StepUpKeyRecord): Promise<void>;
  getKey(sessionId: string): Promise<StepUpKeyRecord | null>;
  putChallenge(challenge: StepUpChallengeRecord): Promise<void>;
  /**
   * Atomically removes the challenge and returns it, only if it belongs to `sessionId`. Of two concurrent
   * calls only one gets it, so a proof can never be used twice.
   */
  takeChallenge(id: string, sessionId: string): Promise<StepUpChallengeRecord | null>;
  /** Retention: deletes challenges that expired before `cutoff` (epoch ms); returns how many. */
  deleteExpiredChallenges(cutoff: number): Promise<number>;
  /** Retention: deletes the keys and challenges of sessions that are gone. */
  deleteForSessions(sessionIds: readonly string[]): Promise<void>;
}
