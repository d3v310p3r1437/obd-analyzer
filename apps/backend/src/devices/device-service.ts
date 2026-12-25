import { z } from "zod";
import type { DevicePolicy } from "../config.js";
import type {
  AlertStore,
  CertificateIssuer,
  DeviceBinding,
  DeviceRecord,
  DeviceRepository,
  DeviceStatus,
  TelemetryStore,
} from "../ports/devices.js";
import { DEVICE_STATUSES } from "../ports/devices.js";
import type { CommandStore } from "../ports/commands.js";
import type { KidSyncHooks } from "../commands/kid-sync-service.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, hashesEqual, keyedHash, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound, tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { uuidSchema } from "../shared/schemas.js";
import type { VehicleService } from "../vehicles/vehicle-service.js";
import { claimCodeSchema, deviceIdSchema } from "./claim-code.js";

const label = (max: number) => z.string().regex(new RegExp(`^[A-Za-z0-9][A-Za-z0-9.+_-]{0,${max - 1}}$`));

/** Factory provisioning tool input (not reachable over HTTP; see docs/specs/device-provisioning.md). */
export const registerDeviceSchema = z.strictObject({
  deviceId: deviceIdSchema,
  hardwareRev: label(32),
  firmwareVersion: label(32),
  /** The code printed on the label (`generateClaimCode`). Only its keyed hash is stored. */
  claimCode: claimCodeSchema,
});

export const claimDeviceSchema = z.strictObject({
  deviceId: deviceIdSchema,
  claimCode: claimCodeSchema,
  /** One of the caller's vehicles. */
  vehicleId: uuidSchema,
  /** SECURITY.md §6: explicit; nothing is assumed. */
  locationConsent: z.boolean(),
});

export const updateDeviceSchema = z
  .strictObject({ vehicleId: uuidSchema.optional(), locationConsent: z.boolean().optional() })
  .refine((u) => u.vehicleId !== undefined || u.locationConsent !== undefined, {
    message: "nothing to change",
  });

/** PKCS#10 CSR in PEM; only its shape is checked here, the CA verifies the content and signature. */
export const csrPemSchema = z
  .string()
  .max(4096)
  .regex(
    /^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]{64,}-----END CERTIFICATE REQUEST-----\r?\n?$/,
    "PEM certificate request",
  );

/** What the owner sees. Never the claim code hash, key epoch or another owner's data. */
export interface DeviceView {
  id: string;
  hardwareRev: string;
  firmwareVersion: string;
  status: DeviceStatus;
  /** Null when the vehicle was deleted since; the device stays bound to the user until unbound. */
  vehicleId: string | null;
  locationConsent: boolean;
  claimedAt: number;
  lastSeenAt: number | null;
  certificateExpiresAt: number | null;
}

export interface RegisteredDevice {
  id: string;
  status: DeviceStatus;
  createdAt: number;
}

export interface DeviceServiceDeps {
  devices: DeviceRepository;
  telemetry: TelemetryStore;
  alerts: AlertStore;
  /** Remote command records of each ownership period (P4-01). */
  commands: CommandStore;
  vehicles: VehicleService;
  issuer: CertificateIssuer;
  limiter: RateLimiter;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: DevicePolicy;
  /**
   * Kid table sync (KID_SYNC=on, command-protocol §9): told after every ownership change so the device's kid
   * table follows. Optional; its failures are logged by it and never fail the claim or unbind.
   */
  kidSync?: Pick<KidSyncHooks, "deviceChanged">;
  /**
   * Shares and fleet links of an ownership period: told when it ends, so their rows end too (the binding check
   * already stops them counting). Optional; failures are logged and never fail the unbind.
   */
  ownership?: OwnershipHooks;
}

/** Told after an ownership period ended (unbind, account deletion). */
export interface OwnershipHooks {
  ownershipEnded(
    deviceId: string,
    bindingId: string,
    reason: "owner_changed" | "account_deleted",
  ): Promise<void>;
}

const HOUR = 60 * 60 * 1000;
const CAS_RETRIES = 3;
/** Stands in for the stored hash of a device that does not exist, so both paths do the same work. */
const NO_DEVICE_HASH = "0".repeat(64);

const invalidClaim = () => new ApiError(400, "invalid_claim");

/**
 * Device registry and ownership (PLAN §6.6 `devices`). A user binds a device to one of their vehicles by
 * typing the claim code printed on it; every user-facing call is scoped to the caller and answers 404 for
 * a device they do not own, so device ids cannot be probed.
 */
export class DeviceService {
  constructor(private readonly deps: DeviceServiceDeps) {}

  // --- factory provisioning (internal; no HTTP route) ---------------------------------------------------

  async register(input: z.output<typeof registerDeviceSchema>): Promise<RegisteredDevice> {
    const now = this.deps.clock.now();
    const record: DeviceRecord = {
      id: input.deviceId,
      hardwareRev: input.hardwareRev,
      firmwareVersion: input.firmwareVersion,
      status: "active",
      claimCodeHash: this.claimHash(input.deviceId, input.claimCode),
      claimFailures: 0,
      claimLockedUntil: null,
      binding: null,
      keyEpoch: 1,
      certificate: null,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: null,
      version: 1,
    };
    if (!(await this.deps.devices.create(record))) throw conflict("device_exists");
    this.deps.logger.info("device registered", { deviceId: record.id });
    return { id: record.id, status: record.status, createdAt: now };
  }

  /**
   * Has the configured CA sign the device's CSR (mTLS client certificate, CN = device id) and records its
   * metadata. A previous certificate is revoked. With DEVICE_CA_PROVIDER=none this fails with
   * `503 not_configured` and changes nothing.
   */
  async issueCertificate(
    deviceId: string,
    csrPem: string,
  ): Promise<{ certificatePem: string; notAfter: number }> {
    const id = deviceIdSchema.parse(deviceId);
    const csr = csrPemSchema.parse(csrPem);
    const device = await this.deps.devices.get(id);
    if (!device) throw notFound();
    if (device.status !== "active") throw conflict("device_unavailable");
    const issued = await this.deps.issuer.issue({ deviceId: id, csrPem: csr });
    const previous = device.certificate;
    await this.mutate(id, (d) => ({
      ...d,
      certificate: {
        serialNumber: issued.serialNumber,
        fingerprintSha256: issued.fingerprintSha256,
        notBefore: issued.notBefore,
        notAfter: issued.notAfter,
        issuedAt: this.deps.clock.now(),
      },
    }));
    if (previous !== null) await this.deps.issuer.revoke(previous.serialNumber, "superseded");
    this.deps.logger.info("device certificate issued", { deviceId: id, issuer: this.deps.issuer.name });
    return { certificatePem: issued.certificatePem, notAfter: issued.notAfter };
  }

  /** Operator action (e.g. a stolen or broken device). Retiring revokes the certificate. */
  async setStatus(deviceId: string, status: DeviceStatus): Promise<void> {
    const id = deviceIdSchema.parse(deviceId);
    const next = z.enum(DEVICE_STATUSES).parse(status);
    const updated = await this.mutate(id, (d) => ({ ...d, status: next }));
    if (next === "retired" && updated.certificate !== null) {
      await this.deps.issuer.revoke(updated.certificate.serialNumber, "device_retired");
    }
    this.deps.logger.info("device status changed", { deviceId: id, status: next });
  }

  // --- owner ------------------------------------------------------------------------------------------

  /**
   * Binds a device to one of the caller's vehicles. Every way of failing before the code is known to be
   * right (unknown device, wrong code, locked) gives the same `400 invalid_claim`. Limits: per user per hour,
   * and per user and device at most `claimMaxFailures` tries per `claimLockMs` (so `claimMaxFailures` wrong
   * codes lock that user out of that device). The lock is per user: someone guessing codes for a device
   * cannot lock its rightful owner out (security review 2026-12).
   */
  async claim(userId: string, input: z.output<typeof claimDeviceSchema>): Promise<DeviceView> {
    const { policy, limiter, clock, devices, logger } = this.deps;
    const limit = await limiter.hit(
      `device-claim:user:${userId}`,
      policy.claimMaxAttemptsPerUserPerHour,
      HOUR,
    );
    if (!limit.allowed) throw tooManyRequests(limit.retryAfterMs / 1000);
    await this.requireVehicle(userId, input.vehicleId);

    const now = clock.now();
    // Counted before the code is checked, right or wrong: after `claimMaxFailures` wrong codes even the
    // right one is refused until the window ends.
    const tries = await limiter.hit(
      `device-claim:tries:${userId}:${input.deviceId}`,
      policy.claimMaxFailures,
      policy.claimLockMs,
    );
    const device = await devices.get(input.deviceId);
    const given = this.claimHash(input.deviceId, input.claimCode);
    if (!device) {
      hashesEqual(given, NO_DEVICE_HASH);
      throw invalidClaim();
    }
    const right = hashesEqual(given, device.claimCodeHash);
    if (!tries.allowed) throw invalidClaim();
    if (!right) {
      if (tries.hits === policy.claimMaxFailures) {
        logger.warn("device claim locked for this user after repeated wrong codes", { deviceId: device.id });
      }
      throw invalidClaim();
    }

    // The code is right: the caller holds the device, so the remaining answers may be specific.
    if (device.status !== "active") throw conflict("device_unavailable");
    if (device.binding !== null) throw conflict("already_claimed");
    await this.assertVehicleFree(userId, input.vehicleId, device.id);

    const binding: DeviceBinding = {
      id: randomUuid(),
      userId,
      vehicleId: input.vehicleId,
      locationConsent: input.locationConsent,
      claimedAt: now,
    };
    const updated = await this.mutate(device.id, (d) => {
      if (d.binding !== null) throw conflict("already_claimed");
      return { ...d, binding, claimFailures: 0, claimLockedUntil: null };
    });
    logger.info("device claimed", { deviceId: device.id });
    await this.deps.kidSync?.deviceChanged(device.id, "claim");
    return this.view(updated, new Set([input.vehicleId]));
  }

  async list(userId: string): Promise<DeviceView[]> {
    const live = await this.liveVehicleIds(userId);
    return (await this.deps.devices.listByUser(userId)).map((d) => this.view(d, live));
  }

  async get(userId: string, deviceId: string): Promise<DeviceView> {
    const device = await this.owned(userId, deviceId);
    return this.view(device, await this.liveVehicleIds(userId));
  }

  /**
   * Moves the device to another of the caller's vehicles and/or changes location consent. Withdrawing
   * consent also erases every stored position of this ownership period.
   */
  async update(
    userId: string,
    deviceId: string,
    input: z.output<typeof updateDeviceSchema>,
  ): Promise<DeviceView> {
    const current = await this.owned(userId, deviceId);
    if (input.vehicleId !== undefined) {
      await this.requireVehicle(userId, input.vehicleId);
      await this.assertVehicleFree(userId, input.vehicleId, current.id);
    }
    const updated = await this.mutate(current.id, (d) => {
      if (d.binding === null || d.binding.userId !== userId || d.binding.id !== current.binding?.id) {
        throw notFound();
      }
      return {
        ...d,
        binding: {
          ...d.binding,
          vehicleId: input.vehicleId ?? d.binding.vehicleId,
          locationConsent: input.locationConsent ?? d.binding.locationConsent,
        },
      };
    });
    const binding = updated.binding;
    if (binding !== null && current.binding?.locationConsent === true && !binding.locationConsent) {
      await this.deps.telemetry.clearLocation(updated.id, binding.id);
      await this.deps.commands.clearLocation(updated.id, binding.id);
    }
    return this.view(updated, await this.liveVehicleIds(userId));
  }

  /**
   * Ends the caller's ownership: deletes the telemetry, alerts and commands of this ownership period and bumps the
   * key epoch (SECURITY.md §4; previous kids become invalid). Transfer = unbind, then the new owner claims
   * with the printed code.
   */
  async unbind(userId: string, deviceId: string): Promise<void> {
    const current = await this.owned(userId, deviceId);
    await this.release(current, userId, "unbind");
  }

  /** Account deletion: releases every device of the user (and deletes their telemetry and alerts). */
  async releaseAllForUser(userId: string): Promise<void> {
    for (const device of await this.deps.devices.listByUser(userId)) {
      await this.release(device, userId, "account_deleted");
    }
  }

  /** The caller's current binding of the device, for telemetry and alert reads; 404 otherwise. */
  async requireBinding(userId: string, deviceId: string): Promise<{ deviceId: string; bindingId: string }> {
    const device = await this.owned(userId, deviceId);
    if (device.binding === null) throw notFound();
    return { deviceId: device.id, bindingId: device.binding.id };
  }

  // --- internals ----------------------------------------------------------------------------------------

  private claimHash(deviceId: string, normalizedCode: string): string {
    return keyedHash(this.deps.keys.deviceClaim, "device-claim", deviceId, normalizedCode);
  }

  private async release(
    device: DeviceRecord,
    userId: string,
    trigger: "unbind" | "account_deleted",
  ): Promise<void> {
    const binding = device.binding;
    if (binding === null || binding.userId !== userId) throw notFound();
    await this.mutate(device.id, (d) => {
      if (d.binding?.id !== binding.id) throw notFound();
      return { ...d, binding: null, keyEpoch: d.keyEpoch + 1 };
    });
    await this.deps.telemetry.deleteBinding(device.id, binding.id);
    await this.deps.alerts.deleteBinding(device.id, binding.id);
    await this.deps.commands.deleteBinding(device.id, binding.id);
    this.deps.logger.info("device unbound", { deviceId: device.id });
    try {
      await this.deps.ownership?.ownershipEnded(
        device.id,
        binding.id,
        trigger === "unbind" ? "owner_changed" : "account_deleted",
      );
    } catch (err) {
      this.deps.logger.error("ending shares of an ownership period failed", {
        deviceId: device.id,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
    // The new epoch revokes the old kid on the device (SECURITY.md §4), before any new owner's kid exists.
    await this.deps.kidSync?.deviceChanged(device.id, trigger);
  }

  private async owned(userId: string, rawId: string): Promise<DeviceRecord> {
    const parsed = deviceIdSchema.safeParse(rawId);
    if (!parsed.success) throw badRequest("invalid_id");
    const device = await this.deps.devices.get(parsed.data);
    if (!device || device.binding === null || device.binding.userId !== userId) throw notFound();
    return device;
  }

  private async requireVehicle(userId: string, vehicleId: string): Promise<void> {
    try {
      await this.deps.vehicles.get(userId, vehicleId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound("vehicle_not_found");
      throw err;
    }
  }

  /** One device per vehicle. */
  private async assertVehicleFree(userId: string, vehicleId: string, deviceId: string): Promise<void> {
    const others = await this.deps.devices.listByUser(userId);
    if (others.some((d) => d.id !== deviceId && d.binding?.vehicleId === vehicleId)) {
      throw conflict("vehicle_has_device");
    }
  }

  private async liveVehicleIds(userId: string): Promise<Set<string>> {
    return new Set((await this.deps.vehicles.list(userId)).map((v) => v.id));
  }

  /** Read-modify-write with compare-and-set; `change` may throw to abort. */
  private async mutate(id: string, change: (current: DeviceRecord) => DeviceRecord): Promise<DeviceRecord> {
    for (let attempt = 0; attempt < CAS_RETRIES; attempt++) {
      const current = await this.deps.devices.get(id);
      if (!current) throw notFound();
      const next: DeviceRecord = {
        ...change(current),
        version: current.version + 1,
        updatedAt: this.deps.clock.now(),
      };
      if (await this.deps.devices.compareAndSet(next, current.version)) return next;
    }
    throw conflict("busy");
  }

  private view(d: DeviceRecord, liveVehicles: ReadonlySet<string>): DeviceView {
    const b = d.binding;
    if (b === null) throw notFound();
    return {
      id: d.id,
      hardwareRev: d.hardwareRev,
      firmwareVersion: d.firmwareVersion,
      status: d.status,
      vehicleId: liveVehicles.has(b.vehicleId) ? b.vehicleId : null,
      locationConsent: b.locationConsent,
      claimedAt: b.claimedAt,
      lastSeenAt: d.lastSeenAt,
      certificateExpiresAt: d.certificate?.notAfter ?? null,
    };
  }
}
