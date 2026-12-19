/**
 * Connection of the backend to the MQTT broker (EMQX, docs/specs/device-provisioning.md §4). The adapter
 * (src/adapters/mqtt-transport.ts, MQTT.js) connects with the backend's own client certificate; tests use a
 * fake. MQTT_BRIDGE=none (the default) creates no transport at all.
 */

export interface MqttMessage {
  topic: string;
  payload: Uint8Array;
}

export interface MqttSubscription {
  /** Topic filter, e.g. `$share/obda/v1/dev/+/telemetry`. */
  filter: string;
  qos: 0 | 1;
}

export interface MqttTransport {
  readonly name: string;
  /**
   * Connects, subscribes and then calls `onMessage` for every message. Resolves once the broker granted
   * every subscription; rejects (and disconnects) otherwise. The adapter reconnects and resubscribes by
   * itself after a lost connection.
   */
  start(subscriptions: readonly MqttSubscription[], onMessage: (message: MqttMessage) => void): Promise<void>;
  /** Disconnects; no `onMessage` call after it resolves. */
  stop(): Promise<void>;
  /**
   * Publishes one message (the command service: `v1/dev/{device_id}/cmd`, QoS 1). Resolves when the broker
   * acknowledged a QoS 1 message; rejects when not connected or on error (nothing is queued).
   */
  publish(topic: string, payload: Uint8Array, qos: 0 | 1): Promise<void>;
}
