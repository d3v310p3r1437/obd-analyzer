import { base64urlEncode } from "@obda/core";
import { stepUpSmsKeyPurpose } from "@obda/protocol";
import type { AuthContext } from "../auth/session-service.js";
import type { StepUpService } from "../auth/step-up-service.js";
import { userKid } from "../commands/schema.js";
import type { SmsKeyPolicy } from "../config.js";
import { deviceIdSchema } from "../devices/claim-code.js";
import type { DeviceRecord, DeviceRepository } from "../ports/devices.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { SmsKeyDeriver } from "../ports/sms-keys.js";
import type { Clock } from "../shared/clock.js";
import type { ServerKeys } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

/*
 * SMS fallback key delivery (proposal: docs/specs/device-provisioning.md §9; SECURITY-REVIEW).
 *
 * The phone needs K_user (command-protocol §2) to sign command SMS. The server derives it from the device
 * root key K_dev in its vault for (caller, device's current key epoch) and hands it over once per request,
 * only to the device's current owner and only with a fresh step-up proof made for `smskey:<device>` (so a
 * stolen access token alone cannot fetch it). The key is never logged or stored by the server. The kid is
 * the same one the command service signs MQTT commands with, so one kid-table entry on the device serves
 * both channels. A new owner (or the same one after unbind) gets a new epoch, hence a new kid and key; the
 * app notices the kid change through `status` and drops its old key.
 */

export interface SmsKeyStatusView {
  /** False when the server has no vault (SMS_KEY_VAULT=none). */
  enabled: boolean;
  /** The caller's current kid on this device: compare with the stored one, re-fetch when it differs. */
  kid: string;
  epoch: number;
}

export interface SmsKeyGrantView {
  deviceId: string;
  kid: string;
  epoch: number;
  /** K_user, 32 bytes in base64url (43 characters). Keep only in the phone's secure storage. */
  key: string;
  /**
   * Server unix seconds. The phone starts its SMS counter for this kid at or above it, so a key fetched
   * again (new phone, reinstall) never repeats a counter the device has already seen.
   */
  ctrFloor: number;
  issuedAt: number;
}

export interface SmsKeyServiceDeps {
  devices: DeviceRepository;
  deriver: SmsKeyDeriver;
  stepUp: StepUpService;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: SmsKeyPolicy;
}

const HOUR = 3_600_000;

export class SmsKeyService {
  constructor(private readonly deps: SmsKeyServiceDeps) {}

  async status(userId: string, deviceId: string): Promise<SmsKeyStatusView> {
    const device = await this.owned(userId, deviceId);
    return {
      enabled: this.deps.deriver.enabled,
      kid: userKid(this.deps.keys, device.id, userId, device.keyEpoch),
      epoch: device.keyEpoch,
    };
  }

  /** Order: ownership (404) → active (409) → vault (503) → step-up (403) → rate limit (429) → derive. */
  async issue(auth: AuthContext, deviceId: string, proof: string | undefined): Promise<SmsKeyGrantView> {
    const { deriver, stepUp, limiter, keys, clock, logger, policy } = this.deps;
    const device = await this.owned(auth.userId, deviceId);
    if (device.status !== "active") throw conflict("device_inactive");
    if (!deriver.enabled) throw new ApiError(503, "sms_keys_not_configured");
    await stepUp.require(auth, proof, stepUpSmsKeyPurpose(device.id));
    const rate = await limiter.hit(`smskey:${auth.userId}:${device.id}`, policy.maxIssuesPerHour, HOUR);
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);

    const key = await deriver.deriveUserKey(device.id, auth.userId, device.keyEpoch);
    if (key === null || key.length !== 32) throw new ApiError(503, "sms_key_unavailable");
    const now = clock.now();
    const kid = userKid(keys, device.id, auth.userId, device.keyEpoch);
    const grant: SmsKeyGrantView = {
      deviceId: device.id,
      kid,
      epoch: device.keyEpoch,
      key: base64urlEncode(key),
      ctrFloor: Math.floor(now / 1000),
      issuedAt: now,
    };
    key.fill(0);
    // Who and which kid only: never the key, the device's phone number or the proof.
    logger.info("sms key issued", { userId: auth.userId, kid, epoch: device.keyEpoch });
    return grant;
  }

  private async owned(userId: string, rawId: string): Promise<DeviceRecord> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device || device.binding === null || device.binding.userId !== userId) throw notFound();
    return device;
  }
}
