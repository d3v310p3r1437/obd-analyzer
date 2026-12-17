import type { AlertNotifierName } from "../config.js";
import type { AlertNotifier, AlertRecord } from "../ports/devices.js";
import type { Logger } from "../shared/logger.js";

/**
 * Default notifier until the owner picks push (FCM/APNs) and SMS providers (docs/OWNER-ACTIONS.md):
 * writes one log line per alert with its id, type and severity only. No user id, device id, vehicle,
 * phone number, location, voltage or DTC is logged. The owner still sees every alert in the app through
 * `GET /v1/devices/:id/alerts`.
 */
export class LogAlertNotifier implements AlertNotifier {
  readonly name = "log";

  constructor(private readonly logger: Logger) {}

  async notify(alert: AlertRecord): Promise<void> {
    this.logger.info("alert raised", { alertId: alert.id, type: alert.type, severity: alert.severity });
  }
}

/** Test notifier: keeps every alert in memory. */
export class OutboxAlertNotifier implements AlertNotifier {
  readonly name = "outbox";
  readonly sent: AlertRecord[] = [];
  /** Set to make the next notifications fail (simulates a provider outage). */
  failNext = 0;

  async notify(alert: AlertRecord): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("outbox: simulated notifier failure");
    }
    this.sent.push(structuredClone(alert));
  }
}

export function createAlertNotifier(name: AlertNotifierName, logger: Logger): AlertNotifier {
  switch (name) {
    case "log":
      return new LogAlertNotifier(logger);
  }
}
