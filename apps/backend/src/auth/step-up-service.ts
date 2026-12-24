import { base64urlDecode, base64urlEncode } from "@obda/core";
import { isStepUpPurpose, isValidStepUpPublicKey, verifyStepUp } from "@obda/protocol";
import { z } from "zod";
import type { StepUpPolicy } from "../config.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { StepUpStore } from "../ports/step-up.js";
import type { Clock } from "../shared/clock.js";
import { randomBytes, randomUuid } from "../shared/crypto.js";
import { ApiError, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { AuthContext } from "./session-service.js";

/*
 * Server-checked step-up (SECURITY-REVIEW; proposal in docs/specs/device-provisioning.md §9).
 *
 * 1. Sign-in (`POST /v1/auth/otp/verify`) may carry `stepUpPublicKey`: a P-256 key the app made for this
 *    session. It is enrolled only together with a fresh OTP, so a stolen access or refresh token cannot
 *    enroll a key of its own.
 * 2. `POST /v1/auth/step-up/challenge { purpose }` → `{ challengeId, nonce, expiresAt }` (≤ 60 s).
 * 3. After biometric/PIN the app signs the challenge with the session key and sends
 *    `X-Obda-Step-Up: <challengeId>.<signature>` with the protected request.
 * 4. `require` takes the challenge out of the store (single use, also when the signature is wrong), checks
 *    session, user, purpose, expiry and the signature.
 *
 * The proof binds user + session (the phone) + purpose (device and command, or the SMS key of a device).
 * Nothing about it is logged except the outcome.
 */

/** Header that carries the proof: `<challengeId>.<base64url signature>`. */
export const STEP_UP_HEADER = "x-obda-step-up";

/** 65-byte uncompressed P-256 point in base64url. */
export const stepUpPublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{87}$/, "65-byte uncompressed P-256 key in base64url")
  .refine((value) => {
    try {
      return isValidStepUpPublicKey(base64urlDecode(value));
    } catch {
      return false;
    }
  }, "not a P-256 point");

export const stepUpChallengeRequestSchema = z.strictObject({
  purpose: z.string().max(160).refine(isStepUpPurpose, "a step-up purpose (@obda/protocol isStepUpPurpose)"),
});

const PROOF_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{86})$/;

export interface StepUpChallengeView {
  challengeId: string;
  nonce: string;
  expiresAt: number;
}

export interface StepUpServiceDeps {
  store: StepUpStore;
  limiter: RateLimiter;
  clock: Clock;
  logger: Logger;
  policy: StepUpPolicy;
}

const TEN_MINUTES = 10 * 60_000;

export const stepUpRequired = () => new ApiError(403, "step_up_required");
export const stepUpInvalid = () => new ApiError(403, "step_up_invalid");

function decodeKey(publicKey: string): Uint8Array {
  try {
    return base64urlDecode(publicKey);
  } catch {
    return new Uint8Array(0);
  }
}

export class StepUpService {
  constructor(private readonly deps: StepUpServiceDeps) {}

  /** STEP_UP_REQUIRED=1 (default): high-risk remote commands must carry a proof. */
  get requiredForCommands(): boolean {
    return this.deps.policy.required;
  }

  /** Called right after a successful OTP sign-in, for the session it created. */
  async enroll(userId: string, sessionId: string, publicKey: string): Promise<void> {
    // The schema already checked it; checked again so no other caller can store a bad key.
    if (!stepUpPublicKeySchema.safeParse(publicKey).success) throw new ApiError(400, "invalid_request");
    await this.deps.store.putKey({ sessionId, userId, publicKey, createdAt: this.deps.clock.now() });
    this.deps.logger.info("step-up key enrolled", { sessionId });
  }

  async challenge(auth: AuthContext, purpose: string): Promise<StepUpChallengeView> {
    const { store, limiter, clock, policy } = this.deps;
    const key = await store.getKey(auth.sessionId);
    // 409: this session signed in without a key (older app, or a server that lost it): sign in again.
    if (!key || key.userId !== auth.userId) throw new ApiError(409, "step_up_not_enrolled");
    const rate = await limiter.hit(`stepup:${auth.sessionId}`, policy.maxChallengesPer10Min, TEN_MINUTES);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);
    const now = clock.now();
    const challenge = {
      id: randomUuid(),
      sessionId: auth.sessionId,
      userId: auth.userId,
      purpose,
      nonce: base64urlEncode(randomBytes(32)),
      createdAt: now,
      expiresAt: now + policy.challengeTtlMs,
    };
    await store.putChallenge(challenge);
    return { challengeId: challenge.id, nonce: challenge.nonce, expiresAt: challenge.expiresAt };
  }

  /**
   * Checks and spends the proof for `purpose`. Throws 403 `step_up_required` when there is none and 403
   * `step_up_invalid` for anything wrong (unknown, used, expired, other session, user or purpose, bad
   * signature): the caller learns nothing more.
   */
  async require(auth: AuthContext, proof: string | undefined, purpose: string): Promise<void> {
    if (proof === undefined || proof.length === 0) throw stepUpRequired();
    const match = PROOF_RE.exec(proof);
    if (!match?.[1] || !match[2]) throw stepUpInvalid();
    const { store, clock, logger } = this.deps;
    const challenge = await store.takeChallenge(match[1], auth.sessionId);
    const key = challenge ? await store.getKey(auth.sessionId) : null;
    const ok =
      challenge !== null &&
      key !== null &&
      challenge.userId === auth.userId &&
      key.userId === auth.userId &&
      challenge.purpose === purpose &&
      clock.now() <= challenge.expiresAt &&
      verifyStepUp(
        {
          challengeId: challenge.id,
          nonce: challenge.nonce,
          sessionId: auth.sessionId,
          purpose: challenge.purpose,
        },
        match[2],
        decodeKey(key.publicKey),
      );
    if (!ok) {
      logger.warn("step-up proof refused", { sessionId: auth.sessionId });
      throw stepUpInvalid();
    }
  }

  /** Retention job: expired challenges. */
  async purgeExpired(): Promise<number> {
    return this.deps.store.deleteExpiredChallenges(this.deps.clock.now());
  }

  /** Retention job: the keys of sessions the session store has just deleted. */
  async forgetSessions(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length > 0) await this.deps.store.deleteForSessions(sessionIds);
  }
}
