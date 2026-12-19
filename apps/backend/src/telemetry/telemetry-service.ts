import { utf8Decode, utf8Encode } from "@obda/core";
import { z } from "zod";
import type { DevicePolicy } from "../config.js";
import type { AlertService } from "../alerts/alert-service.js";
import type {
  AlertRecord,
  AlertStore,
  DeviceBinding,
  DeviceRecord,
  DeviceRepository,
  NewTelemetryPoint,
  PowerState,
  TelemetryPoint,
  TelemetryStore,
} from "../ports/devices.js";
import type { RateLimiter } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { badRequest } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { DEVICE_ID } from "../devices/claim-code.js";
import { normalizeDtcs } from "../alerts/rules.js";
import { deviceEventSchema, telemetryMessageSchema } from "./schema.js";

/**
 * Why a device message was not stored. The MQTT bridge (src/telemetry/mqtt-bridge.ts) counts these per
 * reason; nothing is logged per message, so a misbehaving device cannot flood the logs.
 */
export type IngestRejection =
  | "invalid_device_id"
  | "rate_limited"
  | "too_large"
  | "malformed"
  | "schema"
  | "unknown_device"
  | "inactive"
  | "unclaimed"
  | "before_claim"
  | "clock_ahead"
  | "too_old";

export type IngestResult =
  { accepted: true; alerts: AlertRecord[] } | { accepted: false; reason: IngestRejection };

/**
 * Entry point for the MQTT bridge (docs/specs/device-provisioning.md §4). `deviceId` must come from
 * the topic that EMQX's ACL ties to the client certificate's CN, never from the payload.
 */
export interface TelemetryIngest {
  ingestTelemetry(deviceId: string, payload: string | Uint8Array): Promise<IngestResult>;
  ingestEvent(deviceId: string, payload: string | Uint8Array): Promise<IngestResult>;
}

const MAX_EPOCH_MS = 4_102_444_800_000;
const epochMs = z.coerce.number().int().min(0).max(MAX_EPOCH_MS);

export const telemetryRangeQuerySchema = z.strictObject({
  /** Inclusive, epoch ms. Default: `to` minus one day. */
  from: epochMs.optional(),
  /** Exclusive, epoch ms. Default: now (plus the accepted clock skew). */
  to: epochMs.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  /** `nextCursor` of the previous page. */
  cursor: z
    .string()
    .regex(/^\d{1,16}\.\d{1,16}$/, "cursor")
    .optional(),
});
export type TelemetryRangeInput = z.output<typeof telemetryRangeQuerySchema>;

/** What the API returns for one sample. */
export interface TelemetryView {
  ts: number;
  receivedAt: number;
  powerState: PowerState;
  batteryMv: number;
  ignition: boolean;
  /** 1e-7 degrees; null without a fix or without location consent. */
  location: { latE7: number; lonE7: number } | null;
  speedKmh: number | null;
  dtcs: string[] | null;
  motion: boolean | null;
  coolantC: number | null;
}

export interface TelemetryPage {
  points: TelemetryView[];
  /** Pass as `cursor` for the next page; null when this was the last one. */
  nextCursor: string | null;
}

export function telemetryView(p: TelemetryPoint): TelemetryView {
  return {
    ts: p.ts,
    receivedAt: p.receivedAt,
    powerState: p.powerState,
    batteryMv: p.batteryMv,
    ignition: p.ignition,
    location: p.latE7 !== null && p.lonE7 !== null ? { latE7: p.latE7, lonE7: p.lonE7 } : null,
    speedKmh: p.speedKmh,
    dtcs: p.dtcs,
    motion: p.motion,
    coolantC: p.coolantC,
  };
}

export interface TelemetryServiceDeps {
  devices: DeviceRepository;
  telemetry: TelemetryStore;
  alertStore: AlertStore;
  alerts: AlertService;
  limiter: RateLimiter;
  clock: Clock;
  logger: Logger;
  policy: DevicePolicy;
}

const MINUTE = 60_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: IngestRejection };

/**
 * Telemetry ingest (PLAN §6.6 `telemetry`) and the owner's read access. Storage is behind the
 * `TelemetryStore` port: in memory by default, TimescaleDB with DEVICE_STORE=postgres
 * (src/adapters/postgres/devices.ts).
 */
export class TelemetryService implements TelemetryIngest {
  constructor(private readonly deps: TelemetryServiceDeps) {}

  async ingestTelemetry(deviceId: string, payload: string | Uint8Array): Promise<IngestResult> {
    const pre = await this.precheck(deviceId, payload, telemetryMessageSchema);
    if (!pre.ok) return { accepted: false, reason: pre.reason };
    const { device, binding, message, receivedAt } = pre.value;
    const ts = message.ts * 1000;
    const timing = this.checkTime(ts, receivedAt, binding);
    if (timing !== null) return { accepted: false, reason: timing };

    // SECURITY.md §6: without the owner's consent the position is dropped here and never stored.
    const located = binding.locationConsent && message.lat_e7 !== undefined && message.lon_e7 !== undefined;
    const point: NewTelemetryPoint = {
      deviceId: device.id,
      bindingId: binding.id,
      ts,
      receivedAt,
      powerState: message.pwr,
      batteryMv: message.vbat_mv,
      ignition: message.ign,
      latE7: located ? (message.lat_e7 ?? null) : null,
      lonE7: located ? (message.lon_e7 ?? null) : null,
      speedKmh: message.spd_kmh ?? null,
      dtcs: message.dtc === undefined ? null : normalizeDtcs(message.dtc),
      motion: message.motion ?? null,
      coolantC: message.coolant_c ?? null,
    };
    await this.deps.telemetry.append(point);
    await this.deps.devices.touch(device.id, receivedAt);
    const alerts = await this.deps.alerts.onTelemetry(device.id, binding, point, receivedAt);
    return { accepted: true, alerts };
  }

  async ingestEvent(deviceId: string, payload: string | Uint8Array): Promise<IngestResult> {
    const pre = await this.precheck(deviceId, payload, deviceEventSchema);
    if (!pre.ok) return { accepted: false, reason: pre.reason };
    const { device, binding, message, receivedAt } = pre.value;
    const ts = message.ts * 1000;
    const timing = this.checkTime(ts, receivedAt, binding);
    if (timing !== null) return { accepted: false, reason: timing };

    await this.deps.devices.touch(device.id, receivedAt);
    // v1 has one event type ("last_gasp"); the schema refuses any other.
    const alerts = await this.deps.alerts.onLastGasp(
      device.id,
      binding,
      { ts, batteryMv: message.vbat_mv ?? null },
      receivedAt,
    );
    return { accepted: true, alerts };
  }

  async latest(deviceId: string, bindingId: string): Promise<TelemetryView | null> {
    const p = await this.deps.telemetry.latest(deviceId, bindingId);
    return p ? telemetryView(p) : null;
  }

  /** Ascending by time, at most `pageMax` points, spans up to `rangeMaxMs`. */
  async range(deviceId: string, bindingId: string, input: TelemetryRangeInput): Promise<TelemetryPage> {
    const { policy, clock } = this.deps;
    const now = clock.now();
    // By default up to the newest device time ingest accepts (clocks may run a little ahead).
    const to = input.to ?? now + policy.telemetryMaxClockAheadMs + 1;
    const from = input.from ?? (input.to ?? now) - policy.rangeDefaultMs;
    if (from >= to) throw badRequest("invalid_range", "from must be before to");
    if (to - from > policy.rangeMaxMs) throw badRequest("range_too_long");
    const limit = Math.min(input.limit ?? policy.pageDefault, policy.pageMax);
    let after: { ts: number; seq: number } | null = null;
    if (input.cursor !== undefined) {
      const [ts, seq] = input.cursor.split(".").map(Number);
      if (ts === undefined || seq === undefined || !Number.isSafeInteger(ts) || !Number.isSafeInteger(seq)) {
        throw badRequest("invalid_cursor");
      }
      after = { ts, seq };
    }
    const rows = await this.deps.telemetry.range({ deviceId, bindingId, from, to, after, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      points: page.map(telemetryView),
      nextCursor: rows.length > limit && last ? `${last.ts}.${last.seq}` : null,
    };
  }

  /**
   * Retention (SECURITY.md §6, default 90 days): deletes old telemetry and alerts. Run daily by the
   * `retention-purge` job (src/jobs/background.ts).
   */
  async purgeExpired(): Promise<{ telemetry: number; alerts: number }> {
    const cutoff = this.deps.clock.now() - this.deps.policy.telemetryRetentionMs;
    const telemetry = await this.deps.telemetry.deleteOlderThan(cutoff);
    const alerts = await this.deps.alertStore.deleteOlderThan(cutoff);
    this.deps.logger.info("telemetry retention", { telemetry, alerts });
    return { telemetry, alerts };
  }

  /**
   * Cheap checks first (id, rate limit, size), then parsing, then the device. The per-device limit counts
   * every message, accepted or not, so a broken device cannot keep the store busy.
   */
  private async precheck<S extends z.ZodType>(
    deviceId: string,
    payload: string | Uint8Array,
    schema: S,
  ): Promise<
    Parsed<{ device: DeviceRecord; binding: DeviceBinding; message: z.output<S>; receivedAt: number }>
  > {
    const { policy, limiter, clock, devices } = this.deps;
    if (!DEVICE_ID.test(deviceId)) return { ok: false, reason: "invalid_device_id" };
    const limit = await limiter.hit(
      `telemetry:device:${deviceId}`,
      policy.telemetryMaxMessagesPerMinute,
      MINUTE,
    );
    if (!limit.allowed) return { ok: false, reason: "rate_limited" };

    const parsed = this.parse(payload, schema);
    if (!parsed.ok) return parsed;

    const device = await devices.get(deviceId);
    if (!device) return { ok: false, reason: "unknown_device" };
    if (device.status !== "active") return { ok: false, reason: "inactive" };
    // Nobody owns the device: there is nobody to show the data to, so it is not kept.
    if (device.binding === null) return { ok: false, reason: "unclaimed" };
    return {
      ok: true,
      value: { device, binding: device.binding, message: parsed.value, receivedAt: clock.now() },
    };
  }

  private parse<S extends z.ZodType>(payload: string | Uint8Array, schema: S): Parsed<z.output<S>> {
    const { telemetryMaxBytes } = this.deps.policy;
    let text: string;
    if (typeof payload === "string") {
      if (payload.length > telemetryMaxBytes || utf8Encode(payload).length > telemetryMaxBytes) {
        return { ok: false, reason: "too_large" };
      }
      text = payload;
    } else {
      if (payload.length > telemetryMaxBytes) return { ok: false, reason: "too_large" };
      try {
        text = utf8Decode(payload);
      } catch {
        return { ok: false, reason: "malformed" };
      }
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const result = schema.safeParse(json);
    return result.success ? { ok: true, value: result.data } : { ok: false, reason: "schema" };
  }

  /**
   * Device time must be plausible: not ahead of the server, not older than the buffer the device may
   * hold, and not from before the current owner claimed the device (that data was never theirs).
   */
  private checkTime(ts: number, receivedAt: number, binding: DeviceBinding): IngestRejection | null {
    const { policy } = this.deps;
    if (ts > receivedAt + policy.telemetryMaxClockAheadMs) return "clock_ahead";
    if (ts < receivedAt - policy.telemetryMaxBacklogMs) return "too_old";
    // Device time has whole seconds: the second in which the claim happened still counts.
    if (ts < Math.floor(binding.claimedAt / 1000) * 1000) return "before_claim";
    return null;
  }
}
