import type { AuthPolicy } from "../config.js";
import type { OtpChallengeRepository, RateLimiter, UserRepository } from "../ports/repositories.js";
import type { SmsSender } from "../ports/sms-sender.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, hashesEqual, keyedHash, randomDigits, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { maskPhone, parsePhone } from "../shared/phone.js";
import { rateLimitKeyForIp } from "../shared/client-ip.js";

export const OTP_DIGITS = 6;
const OTP_FORMAT = /^\d{6}$/;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface OtpServiceDeps {
  users: UserRepository;
  challenges: OtpChallengeRepository;
  limiter: RateLimiter;
  sms: SmsSender;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: AuthPolicy;
}

export interface OtpRequestResult {
  /** Seconds until another code may be requested for this number. */
  retryAfterSeconds: number;
  expiresInSeconds: number;
}

export interface OtpVerifyResult {
  userId: string;
  isNewUser: boolean;
}

/**
 * Phone-number login with one-time codes (PLAN §6.6 `auth`).
 *
 * - Codes: 6 digits from a CSPRNG; only HMAC(server OTP key, phone key, challenge id, code) is stored.
 * - A code expires after `otpTtlMs`, allows `otpMaxAttempts` guesses, and works once.
 * - Requesting a new code replaces the old one; requests are limited by cooldown, per phone, per IP and by
 *   a server-wide hourly and daily SMS budget (alert line at 80 %).
 * - No user enumeration or state leak: requesting a code never looks at users, and every verification
 *   failure (wrong code, expired, attempts used up, no pending code, unknown number) is the same
 *   `401 invalid_code`. Only the per-IP verify limit answers differently (429); it says nothing about
 *   the number. Requesting a code does answer 429 during the resend cooldown: that tells a caller that a
 *   code was sent to the number in the last minute, an accepted trade-off for SMS cost control.
 * - Logs carry no codes and no phone numbers.
 */
export class OtpService {
  constructor(private readonly deps: OtpServiceDeps) {}

  async requestCode(input: { phone: string; ip: string }): Promise<OtpRequestResult> {
    const { policy, clock } = this.deps;
    const e164 = this.parse(input.phone);
    const phoneKey = this.phoneKey(e164);
    const now = clock.now();

    await this.limit(`otp-send:ip:${rateLimitKeyForIp(input.ip)}`, policy.otpMaxSendsPerIpPerHour, HOUR);

    const existing = await this.deps.challenges.get(phoneKey);
    if (existing && now - existing.createdAt < policy.otpResendCooldownMs) {
      throw tooManyRequests((existing.createdAt + policy.otpResendCooldownMs - now) / 1000);
    }
    await this.limit(`otp-send:phone:h:${phoneKey}`, policy.otpMaxSendsPerPhonePerHour, HOUR);
    await this.limit(`otp-send:phone:d:${phoneKey}`, policy.otpMaxSendsPerPhonePerDay, DAY);
    // SMS cost cap for the whole server, counted last so refused requests above use none of it.
    await this.globalLimit("hour", policy.otpMaxSendsGlobalPerHour, HOUR);
    await this.globalLimit("day", policy.otpMaxSendsGlobalPerDay, DAY);

    const code = randomDigits(OTP_DIGITS);
    const challengeId = randomUuid();
    await this.deps.challenges.put({
      id: challengeId,
      phoneKey,
      codeHash: this.codeHash(phoneKey, challengeId, code),
      createdAt: now,
      expiresAt: now + policy.otpTtlMs,
      attempts: 0,
    });

    const ttlSeconds = Math.round(policy.otpTtlMs / 1000);
    try {
      await this.deps.sms.sendOtp(e164, code, ttlSeconds);
    } catch (err) {
      // Drop the challenge so the user can retry right away; the per-phone/IP counters still apply.
      if (await this.deps.challenges.consume(phoneKey, challengeId)) {
        this.deps.logger.error("otp sms send failed", { challengeId, error: errorName(err) });
      }
      throw new ApiError(503, "sms_unavailable");
    }
    this.deps.logger.info("otp sent", { challengeId });
    return { retryAfterSeconds: Math.round(policy.otpResendCooldownMs / 1000), expiresInSeconds: ttlSeconds };
  }

  async verifyCode(input: { phone: string; code: string; ip: string }): Promise<OtpVerifyResult> {
    const { policy, clock, challenges } = this.deps;
    const e164 = this.parse(input.phone);
    const phoneKey = this.phoneKey(e164);

    await this.limit(`otp-verify:ip:${rateLimitKeyForIp(input.ip)}`, policy.otpMaxVerifiesPerIpPerHour, HOUR);

    const challenge = await challenges.get(phoneKey);
    if (!challenge || !OTP_FORMAT.test(input.code)) {
      // Same work as a real check so timing does not tell whether a code is pending.
      hashesEqual(this.codeHash(phoneKey, "none", input.code), "0".repeat(64));
      throw invalidCode();
    }
    if (clock.now() >= challenge.expiresAt) {
      await challenges.consume(phoneKey, challenge.id);
      throw invalidCode();
    }

    const attempts = await challenges.incrementAttempts(phoneKey, challenge.id);
    if (attempts === null) throw invalidCode();
    if (attempts > policy.otpMaxAttempts) {
      await challenges.consume(phoneKey, challenge.id);
      throw invalidCode();
    }

    const matches = hashesEqual(this.codeHash(phoneKey, challenge.id, input.code), challenge.codeHash);
    if (!matches) {
      if (attempts >= policy.otpMaxAttempts) await challenges.consume(phoneKey, challenge.id);
      throw invalidCode();
    }
    // Single use: only the first of two concurrent correct submissions wins.
    if (!(await challenges.consume(phoneKey, challenge.id))) throw invalidCode();

    const existing = await this.deps.users.findByPhoneKey(phoneKey);
    if (existing) return { userId: existing.id, isNewUser: false };
    const created = await this.deps.users.createIfAbsent({
      id: randomUuid(),
      phoneKey,
      phoneMasked: maskPhone(e164),
      createdAt: clock.now(),
    });
    this.deps.logger.info("user created", { userId: created.id });
    return { userId: created.id, isNewUser: true };
  }

  /**
   * Retention: deletes login challenges older than a day (codes live at most 15 minutes, the resend
   * cooldown at most 10). Stops a persistent store from keeping the phone keys of abandoned logins.
   */
  async purgeStale(): Promise<number> {
    const deleted = await this.deps.challenges.deleteCreatedBefore(this.deps.clock.now() - DAY);
    if (deleted > 0) this.deps.logger.info("otp retention", { deleted });
    return deleted;
  }

  private parse(phone: string): string {
    const result = parsePhone(phone, this.deps.policy.allowedCountryCodes);
    if (!result.ok) throw badRequest(result.reason);
    return result.e164;
  }

  private phoneKey(e164: string): string {
    return phoneKeyFor(this.deps.keys, e164);
  }

  private codeHash(phoneKey: string, challengeId: string, code: string): string {
    return keyedHash(this.deps.keys.otp, "otp", phoneKey, challengeId, code);
  }

  /**
   * Server-wide SMS budget (all numbers together, shared by every instance with DATA_STORE=postgres). Logs an
   * alert line once when the window reaches 80 % (the operator's cue to look for abuse or raise the cap)
   * and an error line when a request is refused because the cap is used up.
   */
  private async globalLimit(window: "hour" | "day", limit: number, windowMs: number): Promise<void> {
    const result = await this.deps.limiter.hit(`otp-send:global:${window}`, limit, windowMs);
    const warnAt = Math.max(1, Math.ceil(limit * 0.8));
    if (result.allowed && result.hits === warnAt) {
      this.deps.logger.warn("ALERT otp sms budget 80% used", { window, limit, used: warnAt });
    }
    if (!result.allowed) {
      // Once per window (also across instances), not once per refused request.
      const first = await this.deps.limiter.hit(
        `otp-send:global:${window}:alerted`,
        1,
        Math.max(1000, result.retryAfterMs),
      );
      if (first.allowed) {
        this.deps.logger.error("ALERT otp sms budget used up; login codes refused", { window, limit });
      }
      throw tooManyRequests(result.retryAfterMs / 1000);
    }
  }

  private async limit(key: string, limit: number, windowMs: number): Promise<void> {
    const result = await this.deps.limiter.hit(key, limit, windowMs);
    if (!result.allowed) throw tooManyRequests(result.retryAfterMs / 1000);
  }
}

function invalidCode(): ApiError {
  return new ApiError(401, "invalid_code");
}

export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** Phone lookup key: HMAC of the E.164 number, so the plain number is never stored. */
export function phoneKeyFor(keys: ServerKeys, e164: string): string {
  return keyedHash(keys.phone, "phone", e164);
}
