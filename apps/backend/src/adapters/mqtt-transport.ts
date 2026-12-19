import { readFile } from "node:fs/promises";
import type { IClientOptions, ISubscriptionMap, MqttClient } from "mqtt";
import type { MqttBridgeConfig } from "../config.js";
import type { MqttMessage, MqttSubscription, MqttTransport } from "../ports/mqtt.js";
import type { Logger } from "../shared/logger.js";

export interface MqttJsOptions {
  /** mqtts://host:port (mqtt:// only for a loopback dev broker; config.ts enforces it). */
  url: string;
  clientId: string;
  /** PEM contents. `cert` + `key` = the backend's own client certificate (mTLS); `ca` = the broker's CA. */
  ca: string | null;
  cert: string | null;
  key: string | null;
  logger: Logger;
}

/** MQTT 5 SUBACK reason codes of 0x80 and above mean the subscription was refused. */
const SUBACK_FAILURE = 0x80;

/**
 * `MqttTransport` on MQTT.js. TLS always verifies the broker certificate (`rejectUnauthorized`), whatever
 * the environment says. Logs carry error names only: messages may hold host names or certificate details.
 * The private key is kept in memory for reconnects and never logged.
 */
export class MqttJsTransport implements MqttTransport {
  readonly name = "mqtt.js";
  private client: MqttClient | null = null;

  constructor(private readonly options: MqttJsOptions) {}

  async start(
    subscriptions: readonly MqttSubscription[],
    onMessage: (message: MqttMessage) => void,
  ): Promise<void> {
    if (this.client !== null) throw new Error("mqtt transport already started");
    const { connectAsync } = await import("mqtt");
    const { url, clientId, ca, cert, key, logger } = this.options;
    const options: IClientOptions = {
      clientId,
      protocolVersion: 5,
      clean: true,
      keepalive: 60,
      connectTimeout: 30_000,
      reconnectPeriod: 5_000,
      resubscribe: true,
      rejectUnauthorized: true,
    };
    if (ca !== null) options.ca = ca;
    if (cert !== null) options.cert = cert;
    if (key !== null) options.key = key;

    const client = await connectAsync(url, options);
    client.on("message", (topic, payload) => {
      onMessage({ topic, payload: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength) });
    });
    client.on("error", (err) => logger.warn("mqtt connection error", { error: err.name }));
    client.on("offline", () => logger.warn("mqtt broker unreachable; reconnecting"));
    client.on("connect", () => logger.info("mqtt connected"));

    const map: ISubscriptionMap = {};
    for (const s of subscriptions) map[s.filter] = { qos: s.qos };
    try {
      const granted = await client.subscribeAsync(map);
      if (granted.length !== subscriptions.length || granted.some((g) => g.qos >= SUBACK_FAILURE)) {
        throw new Error("mqtt subscription refused by the broker (check its ACL)");
      }
    } catch (err) {
      await client.endAsync(true);
      throw err;
    }
    this.client = client;
  }

  async publish(topic: string, payload: Uint8Array, qos: 0 | 1): Promise<void> {
    const client = this.client;
    // Not queued while offline: a command must reach the device before it expires or not at all.
    if (client === null || !client.connected) throw new Error("mqtt transport not connected");
    await client.publishAsync(topic, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength), {
      qos,
      retain: false,
    });
  }

  async stop(): Promise<void> {
    const client = this.client;
    if (client === null) return;
    this.client = null;
    client.removeAllListeners("message");
    await client.endAsync();
  }
}

/** Reads the PEM files named by the configuration (paths are not secret; file contents are). */
export async function createMqttTransport(config: MqttBridgeConfig, logger: Logger): Promise<MqttTransport> {
  if (config.url === null) throw new Error("MQTT_URL is missing");
  const read = (path: string | null) => (path === null ? Promise.resolve(null) : readFile(path, "utf8"));
  const [ca, cert, key] = await Promise.all([
    read(config.caFile),
    read(config.certFile),
    read(config.keyFile),
  ]);
  return new MqttJsTransport({ url: config.url, clientId: config.clientId, ca, cert, key, logger });
}
