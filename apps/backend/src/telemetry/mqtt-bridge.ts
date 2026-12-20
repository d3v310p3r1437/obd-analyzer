import type { CommandReplyIngest, CommandReplyOutcome } from "../commands/command-service.js";
import type { KidAckOutcome, KidSyncIngest } from "../commands/kid-sync-service.js";
import type { MqttMessage, MqttSubscription, MqttTransport } from "../ports/mqtt.js";
import type { Clock } from "../shared/clock.js";
import type { Logger } from "../shared/logger.js";
import type { IngestRejection, TelemetryIngest } from "./telemetry-service.js";

/**
 * Device → server topics the bridge accepts (command-protocol.md §4, device-provisioning.md §5). The
 * device id charset is the one of `DEVICE_ID` (command-protocol §6.2). Command replies (`ack`, `result`)
 * have their own pattern and go to the command service; `state` is not subscribed.
 */
export const BRIDGE_TOPIC_RE = /^v1\/dev\/([A-Za-z0-9_-]{1,64})\/(telemetry|event)$/;
/** Device → server command replies (command-protocol §4), routed to the command service (P4-01). */
export const COMMAND_REPLY_TOPIC_RE = /^v1\/dev\/([A-Za-z0-9_-]{1,64})\/(ack|result)$/;
/** Device → server kid table acks (command-protocol §9), routed to the kid sync service (KID_SYNC=on). */
export const KID_ACK_TOPIC_RE = /^v1\/dev\/([A-Za-z0-9_-]{1,64})\/admin_ack$/;

/** What happened to one message; counted per outcome, never logged per message. */
export type BridgeOutcome =
  | "accepted"
  | IngestRejection
  | `cmd_${CommandReplyOutcome}`
  | `kid_${KidAckOutcome}`
  | "bad_topic"
  | "overloaded"
  | "error";

export interface MqttBridgeOptions {
  /** EMQX shared subscription group (`$share/{group}/...`): several backend instances split the load. */
  sharedGroup: string;
  /** Messages being ingested at once; more are dropped (counted as `overloaded`) instead of queued. */
  maxInFlight: number;
}

export const DEFAULT_MQTT_BRIDGE_OPTIONS: MqttBridgeOptions = { sharedGroup: "obda", maxInFlight: 64 };

export interface MqttBridgeDeps {
  transport: MqttTransport;
  ingest: TelemetryIngest;
  /** Command replies (P4-01). Without it, `ack`/`result` are not subscribed and count as `bad_topic`. */
  commands?: CommandReplyIngest;
  /**
   * Kid table sync (KID_SYNC=on). Without it, `admin_ack` is not subscribed (`bad_topic`). With it, every
   * accepted telemetry/event message also tells it that the device is online (resend of an unconfirmed table).
   */
  kidSync?: KidSyncIngest;
  clock: Clock;
  logger: Logger;
  options?: MqttBridgeOptions;
}

/** At most one "ingest failed" log line per this period (a database outage would otherwise flood). */
const ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Feeds device messages from the broker into `TelemetryIngest`.
 *
 * Trust: the device id comes from the topic only, never from the payload. EMQX's ACL lets a device publish
 * only under `v1/dev/{its certificate CN}/...` (docs/specs/device-provisioning.md §4); the bridge is the
 * second line: a topic outside the layout is dropped, and `TelemetryIngest` refuses an id that is not a
 * registered, active, claimed device (`unknown_device`, `inactive`, `unclaimed`) before anything is stored.
 * A command reply only ever reaches a command of the topic's device (`cmd_unknown_command` otherwise).
 */
export class MqttBridge {
  private readonly options: MqttBridgeOptions;
  private readonly counts = new Map<BridgeOutcome, number>();
  private readonly pending = new Set<Promise<void>>();
  private running = false;
  private lastErrorLogAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: MqttBridgeDeps) {
    this.options = deps.options ?? DEFAULT_MQTT_BRIDGE_OPTIONS;
  }

  subscriptions(): MqttSubscription[] {
    const group = this.options.sharedGroup;
    const subscriptions: MqttSubscription[] = [
      { filter: `$share/${group}/v1/dev/+/telemetry`, qos: 0 },
      { filter: `$share/${group}/v1/dev/+/event`, qos: 1 },
    ];
    if (this.deps.commands !== undefined) {
      subscriptions.push(
        { filter: `$share/${group}/v1/dev/+/ack`, qos: 1 },
        { filter: `$share/${group}/v1/dev/+/result`, qos: 1 },
      );
    }
    if (this.deps.kidSync !== undefined) {
      subscriptions.push({ filter: `$share/${group}/v1/dev/+/admin_ack`, qos: 1 });
    }
    return subscriptions;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.deps.transport.start(this.subscriptions(), (m) => this.receive(m));
    } catch (err) {
      this.running = false;
      throw err;
    }
    this.deps.logger.info("mqtt bridge started", { transport: this.deps.transport.name });
  }

  /** Stops receiving and waits for the messages already being ingested. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.deps.transport.stop();
    await Promise.allSettled([...this.pending]);
    this.deps.logger.info("mqtt bridge stopped");
  }

  /** Transport callback: starts ingesting without waiting, within the in-flight limit. */
  receive(message: MqttMessage): void {
    if (!this.running) return;
    if (this.pending.size >= this.options.maxInFlight) {
      this.count("overloaded");
      return;
    }
    const job: Promise<void> = this.handle(message).then(
      () => {
        this.pending.delete(job);
      },
      () => {
        this.pending.delete(job);
      },
    );
    this.pending.add(job);
  }

  /** Ingests one message and counts the outcome. Never throws. */
  async handle(message: MqttMessage): Promise<BridgeOutcome> {
    const outcome = await this.process(message);
    this.count(outcome);
    return outcome;
  }

  /** Counters since the previous call (then reset); empty when nothing arrived. */
  takeStats(): Record<string, number> {
    const stats: Record<string, number> = {};
    for (const [outcome, n] of this.counts) stats[outcome] = n;
    this.counts.clear();
    return stats;
  }

  /** Logs and resets the counters (a periodic job). Ids and payloads are never logged. */
  logStats(): void {
    const stats = this.takeStats();
    if (Object.keys(stats).length > 0) this.deps.logger.info("mqtt bridge stats", stats);
  }

  private async process(message: MqttMessage): Promise<BridgeOutcome> {
    const match = BRIDGE_TOPIC_RE.exec(message.topic);
    const deviceId = match?.[1];
    const kind = match?.[2];
    const commands = this.deps.commands;
    const reply = commands === undefined ? null : COMMAND_REPLY_TOPIC_RE.exec(message.topic);
    const replyDevice = reply?.[1];
    try {
      if (commands !== undefined && replyDevice !== undefined) {
        // The device id comes from the topic (the broker's ACL ties it to the certificate), never the payload.
        const outcome =
          reply?.[2] === "ack"
            ? await commands.ingestAck(replyDevice, message.payload)
            : await commands.ingestResult(replyDevice, message.payload);
        return `cmd_${outcome}`;
      }
      const kidSync = this.deps.kidSync;
      const kidAckDevice = kidSync === undefined ? undefined : KID_ACK_TOPIC_RE.exec(message.topic)?.[1];
      if (kidSync !== undefined && kidAckDevice !== undefined) {
        return `kid_${await kidSync.ingestAck(kidAckDevice, message.payload)}`;
      }
      if (deviceId === undefined || kind === undefined) return "bad_topic";
      const result =
        kind === "telemetry"
          ? await this.deps.ingest.ingestTelemetry(deviceId, message.payload)
          : await this.deps.ingest.ingestEvent(deviceId, message.payload);
      // Only a registered, active, claimed device gets this far; the sync throttles and never throws.
      if (result.accepted && kidSync !== undefined) await kidSync.deviceSeen(deviceId);
      return result.accepted ? "accepted" : result.reason;
    } catch (err) {
      const now = this.deps.clock.now();
      if (now - this.lastErrorLogAt >= ERROR_LOG_INTERVAL_MS) {
        this.lastErrorLogAt = now;
        this.deps.logger.error("mqtt bridge ingest failed", {
          error: err instanceof Error ? err.name : typeof err,
        });
      }
      return "error";
    }
  }

  private count(outcome: BridgeOutcome): void {
    this.counts.set(outcome, (this.counts.get(outcome) ?? 0) + 1);
  }
}
