import { base64urlEncode } from "@obda/core";
import { stepUpSmsKeyPurpose } from "@obda/protocol";
import type { AuthContext } from "../auth/session-service.js";
import type { StepUpService } from "../auth/step-up-service.js";
import { userKid } from "../commands/schema.js";
import type { SmsKeyPolicy } from "../config.js";
import { deviceIdSchema } from "../devices/claim-code.js";
import type { KidSyncHooks } from "../commands/kid-sync-service.js";
import type { DeviceRecord, DeviceRepository } from "../ports/devices.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { SmsKeyStateStore } from "../ports/sms-key-state.js";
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
 *
 * Lost phone (command-protocol §2 `gen`, SECURITY.md §4): `revoke` bumps the caller's key generation on the
 * device, which gives a new kid and K_user; the kid table sync then lists the old kid as revoked, so the
 * lost phone's key stops working on the car. Each grant records its counter floor, which the kid table
 * carries to the device (`ctr_floor`).
 */

export interface SmsKeyStatusView {
  /** False when the server has no vault (SMS_KEY_VAULT=none). */
  enabled: boolean;
  /** The caller's current kid on this device: compare with the stored one, re-fetch when it differs. */
  kid: string;
  epoch: number;
  /** Key generation (0 until a phone was reported lost). */
  gen: number;
}

export interface SmsKeyGrantView {
  deviceId: string;
  kid: string;
  epoch: number;
  gen: number;
  /** K_user, 32 bytes in base64url (43 characters). Keep only in the phone's secure storage. */
  key: string;
  /**
   * Server unix seconds. The phone starts its SMS counter for this kid at or above it, so a key fetched
   * again (new phone, reinstall) never repeats a counter the device has already seen.
   */
  ctrFloor: number;
  issuedAt: number;
}

/** "This phone was lost": the kid that no longer works and the caller's new one. */
export interface SmsKeyRevokeView {
  deviceId: string;
  /** The kid the lost phone held: revoked on the device with the next kid table. */
  revokedKid: string;
  /** The caller's new kid; fetch a new key (POST …/sms-key) on the phone that is still in hand. */
  kid: string;
  epoch: number;
  gen: number;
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
  /** Key generation and grant floors per (device, user). */
  state: SmsKeyStateStore;
  /** Kid table sync (KID_SYNC=on): without it nothing can revoke a key on the device, so `revoke` is 503. */
  kidSync?: Pick<KidSyncHooks, "deviceChanged">;
}

const HOUR = 3_600_000;

export class SmsKeyService {
  constructor(private readonly deps: SmsKeyServiceDeps) {}

  async status(userId: string, deviceId: string): Promise<SmsKeyStatusView> {
    const device = await this.owned(userId, deviceId);
    const gen = (await this.deps.state.get(device.id, userId))?.gen ?? 0;
    return {
      enabled: this.deps.deriver.enabled,
      kid: userKid(this.deps.keys, device.id, userId, device.keyEpoch, gen),
      epoch: device.keyEpoch,
      gen,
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

    const now = clock.now();
    const ctrFloor = Math.floor(now / 1000);
    const gen = (await this.deps.state.get(device.id, auth.userId))?.gen ?? 0;
    // The floor is recorded before the key leaves: the kid table never carries a lower one than a phone got.
    // A generation bumped meanwhile (the phone was just reported lost) refuses the grant.
    if (!(await this.deps.state.noteGrant(device.id, auth.userId, gen, ctrFloor, now))) {
      throw conflict("sms_key_revoked");
    }
    const key = await deriver.deriveUserKey(device.id, auth.userId, device.keyEpoch, gen);
    if (key === null || key.length !== 32) throw new ApiError(503, "sms_key_unavailable");
    const kid = userKid(keys, device.id, auth.userId, device.keyEpoch, gen);
    const grant: SmsKeyGrantView = {
      deviceId: device.id,
      kid,
      epoch: device.keyEpoch,
      gen,
      key: base64urlEncode(key),
      ctrFloor,
      issuedAt: now,
    };
    key.fill(0);
    // Who and which kid only: never the key, the device's phone number or the proof.
    logger.info("sms key issued", { userId: auth.userId, kid, epoch: device.keyEpoch, gen });
    await this.deps.kidSync?.deviceChanged(device.id, "sms_key_issued");
    return grant;
  }

  /**
   * "This phone was lost" (owner, own key; step-up is the HTTP layer's, as for sharing). Order: ownership (404)
   * → kid sync (503) → rate limit (429) → generation + 1 → kid table (the old kid revoked on the device).
   * Allowed for an inactive device too: revoking never needs the car to be usable.
   */
  async revoke(auth: AuthContext, deviceId: string): Promise<SmsKeyRevokeView> {
    const { limiter, keys, clock, logger, policy, state, kidSync } = this.deps;
    const device = await this.owned(auth.userId, deviceId);
    if (kidSync === undefined) throw new ApiError(503, "kid_sync_not_configured");
    const rate = await limiter.hit(
      `smskey-revoke:${auth.userId}:${device.id}`,
      policy.maxIssuesPerHour,
      HOUR,
    );
    if (!rate.allowed) throw tooManyRequests(rate.retryAfterMs / 1000);

    const next = await state.bumpGen(device.id, auth.userId, clock.now());
    const view: SmsKeyRevokeView = {
      deviceId: device.id,
      revokedKid: userKid(keys, device.id, auth.userId, device.keyEpoch, next.gen - 1),
      kid: userKid(keys, device.id, auth.userId, device.keyEpoch, next.gen),
      epoch: device.keyEpoch,
      gen: next.gen,
    };
    logger.info("sms key revoked", {
      userId: auth.userId,
      revokedKid: view.revokedKid,
      kid: view.kid,
      gen: next.gen,
    });
    await kidSync.deviceChanged(device.id, "sms_key_lost");
    return view;
  }

  private async owned(userId: string, rawId: string): Promise<DeviceRecord> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device || device.binding === null || device.binding.userId !== userId) throw notFound();
    return device;
  }
}
