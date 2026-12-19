import { z } from "zod";
import type {
  AlertNotifier,
  AlertRecord,
  AlertState,
  AlertStore,
  DeviceBinding,
  DeviceRepository,
} from "../ports/devices.js";
import type { Clock } from "../shared/clock.js";
import { randomUuid } from "../shared/crypto.js";
import type { Logger } from "../shared/logger.js";
import {
  type AlertDraft,
  type AlertThresholds,
  DEFAULT_ALERT_THRESHOLDS,
  type LastGaspEvent,
  type RuleResult,
  type TelemetrySample,
  evaluateLastGasp,
  evaluateOffline,
  evaluateTelemetry,
  initialAlertState,
} from "./rules.js";

export interface AlertServiceDeps {
  alerts: AlertStore;
  devices: DeviceRepository;
  notifier: AlertNotifier;
  clock: Clock;
  logger: Logger;
  thresholds?: AlertThresholds;
}

export const alertListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** What the API returns: the stored alert without owner ids. */
export interface AlertView {
  id: string;
  type: AlertRecord["type"];
  severity: AlertRecord["severity"];
  at: number;
  createdAt: number;
  details: AlertRecord["details"];
}

export function alertView(a: AlertRecord): AlertView {
  return {
    id: a.id,
    type: a.type,
    severity: a.severity,
    at: a.at,
    createdAt: a.createdAt,
    details: a.details,
  };
}

const SWEEP_PAGE = 200;

/**
 * Runs the pure rules (rules.ts) against stored per-binding state, stores the resulting alerts and hands
 * them to the notifier. A notifier failure is logged (error name only) and never loses the stored alert.
 */
export class AlertService {
  private readonly thresholds: AlertThresholds;

  constructor(private readonly deps: AlertServiceDeps) {
    this.thresholds = deps.thresholds ?? DEFAULT_ALERT_THRESHOLDS;
  }

  async onTelemetry(
    deviceId: string,
    binding: DeviceBinding,
    sample: TelemetrySample,
    receivedAt: number,
  ): Promise<AlertRecord[]> {
    return this.apply(deviceId, binding, (prev) =>
      evaluateTelemetry(prev, sample, receivedAt, this.thresholds),
    );
  }

  async onLastGasp(
    deviceId: string,
    binding: DeviceBinding,
    event: LastGaspEvent,
    receivedAt: number,
  ): Promise<AlertRecord[]> {
    return this.apply(deviceId, binding, (prev) => evaluateLastGasp(prev, event, receivedAt));
  }

  /**
   * device_offline for every bound device that has been silent too long. Meant for a periodic job (every
   * few minutes; the scheduler, e.g. BullMQ, comes with the hosting decision). Returns the new alerts.
   */
  async sweepOffline(): Promise<AlertRecord[]> {
    const now = this.deps.clock.now();
    const raised: AlertRecord[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await this.deps.devices.listBound(after, SWEEP_PAGE);
      for (const device of page) {
        if (device.binding === null || device.status !== "active") continue;
        raised.push(
          ...(await this.apply(device.id, device.binding, (prev) =>
            evaluateOffline(prev, now, this.thresholds),
          )),
        );
      }
      const last = page[page.length - 1];
      if (!last || page.length < SWEEP_PAGE) break;
      after = last.id;
    }
    return raised;
  }

  async list(deviceId: string, bindingId: string, limit: number): Promise<AlertView[]> {
    return (await this.deps.alerts.list(deviceId, bindingId, limit)).map(alertView);
  }

  private async apply(
    deviceId: string,
    binding: DeviceBinding,
    evaluate: (prev: AlertState) => RuleResult,
  ): Promise<AlertRecord[]> {
    const { alerts, clock } = this.deps;
    const prev = (await alerts.getState(deviceId, binding.id)) ?? initialAlertState();
    const result = evaluate(prev);
    await alerts.putState(deviceId, binding.id, result.state);
    const records = result.alerts.map((d) => this.record(deviceId, binding, d, clock.now()));
    for (const record of records) {
      await alerts.append(record);
      try {
        await this.deps.notifier.notify(record);
      } catch (err) {
        this.deps.logger.error("alert notification failed", {
          alertId: record.id,
          notifier: this.deps.notifier.name,
          error: err instanceof Error ? err.name : typeof err,
        });
      }
    }
    return records;
  }

  private record(deviceId: string, binding: DeviceBinding, d: AlertDraft, now: number): AlertRecord {
    return {
      id: randomUuid(),
      deviceId,
      bindingId: binding.id,
      userId: binding.userId,
      vehicleId: binding.vehicleId,
      type: d.type,
      severity: d.severity,
      at: d.at,
      createdAt: now,
      details: d.details,
    };
  }
}
