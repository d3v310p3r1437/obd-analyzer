import { describe, expect, it } from "vitest";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import { ManualClock } from "../src/shared/clock.js";
import { BRIDGE_TOPIC_RE, MqttBridge } from "../src/telemetry/mqtt-bridge.js";
import type { IngestResult, TelemetryIngest } from "../src/telemetry/telemetry-service.js";
import {
  FakeMqttTransport,
  PHONE_A,
  RecordingLogger,
  type TestApp,
  createTestApp,
  login,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const OTHER = "OBDA0000000002";
const topic = (id: string, kind: string) => `v1/dev/${id}/${kind}`;

async function setup(options: { claim?: boolean; maxInFlight?: number } = {}) {
  const app = createTestApp();
  const a = await login(app, PHONE_A);
  const car = await app.services.vehicles.create(a.userId, { name: "Car" });
  for (const [id, code] of [
    [DEVICE, "7K3M-9QX2-H4TB"],
    [OTHER, "8K3M-9QX2-H4TC"],
  ] as const) {
    await app.services.devices.register({
      deviceId: id,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: normalizeClaimCode(code),
    });
  }
  const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
  if (options.claim !== false) {
    await app.api.claimDevice(auth, {
      deviceId: DEVICE,
      claimCode: "7K3M9QX2H4TB",
      vehicleId: car.id,
      locationConsent: true,
    });
  }
  const transport = new FakeMqttTransport();
  const bridge = new MqttBridge({
    transport,
    ingest: app.services.telemetry,
    clock: app.clock,
    logger: app.logger,
    options: { sharedGroup: "obda", maxInFlight: options.maxInFlight ?? 64 },
  });
  await bridge.start();
  return { app, auth, transport, bridge };
}

const sample = (app: TestApp, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    ts: Math.floor(app.clock.now() / 1000),
    pwr: "STANDBY",
    vbat_mv: 12_600,
    ign: false,
    ...over,
  });

/** Waits until the bridge has finished every message it started. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("MQTT bridge", () => {
  it("subscribes to the device telemetry and event topics with a shared group", async () => {
    const { transport } = await setup();
    expect(transport.started).toBe(true);
    expect(transport.subscriptions).toEqual([
      { filter: "$share/obda/v1/dev/+/telemetry", qos: 0 },
      { filter: "$share/obda/v1/dev/+/event", qos: 1 },
    ]);
  });

  it("feeds telemetry from the topic's device into ingest", async () => {
    const { app, auth, transport, bridge } = await setup();
    transport.deliver(topic(DEVICE, "telemetry"), sample(app, { vbat_mv: 12_500 }));
    await settle();
    expect(bridge.takeStats()).toEqual({ accepted: 1 });
    expect((await app.api.latestTelemetry(auth, DEVICE)).point?.batteryMv).toBe(12_500);
  });

  it("raises the last-gasp alert from an event", async () => {
    const { app, auth, transport, bridge } = await setup();
    transport.deliver(
      topic(DEVICE, "event"),
      JSON.stringify({ v: 1, ts: Math.floor(app.clock.now() / 1000), type: "last_gasp", vbat_mv: 5_000 }),
    );
    await settle();
    expect(bridge.takeStats()).toEqual({ accepted: 1 });
    expect((await app.api.listAlerts(auth, DEVICE, {}))[0]?.type).toBe("battery_disconnected");
  });

  it("refuses a device id that is not a registered, claimed device", async () => {
    const { app, transport, bridge } = await setup();
    transport.deliver(topic("OBDA9999999999", "telemetry"), sample(app)); // never registered
    transport.deliver(topic(OTHER, "telemetry"), sample(app)); // registered, nobody owns it
    transport.deliver(
      topic(OTHER, "event"),
      JSON.stringify({ v: 1, ts: Math.floor(app.clock.now() / 1000), type: "last_gasp" }),
    );
    await settle();
    expect(bridge.takeStats()).toEqual({ unknown_device: 1, unclaimed: 2 });
    expect(app.repos.telemetry.dump()).toEqual([]);
  });

  it("takes the device id from the topic only: a payload naming another device is refused", async () => {
    const { app, transport, bridge } = await setup();
    // A sample published under another (unclaimed) device's topic is judged as that device's: refused.
    transport.deliver(topic(OTHER, "telemetry"), sample(app));
    // A payload cannot name a device: an id key is refused by the strict schema.
    transport.deliver(topic(DEVICE, "telemetry"), sample(app, { device_id: OTHER }));
    await settle();
    expect(bridge.takeStats()).toEqual({ unclaimed: 1, schema: 1 });
    expect(app.repos.telemetry.dump()).toEqual([]);
  });

  it("drops topics outside the v1/dev/{device_id}/(telemetry|event) layout", async () => {
    const { app, transport, bridge } = await setup();
    const bad = [
      topic(DEVICE, "cmd"),
      topic(DEVICE, "state"),
      topic(DEVICE, "ack"),
      `v1/dev/${DEVICE}/telemetry/extra`,
      `v1/dev/${DEVICE}`,
      "v1/dev//telemetry",
      "v1/dev/+/telemetry",
      "v1/dev/#",
      "v1/dev/../telemetry",
      `v2/dev/${DEVICE}/telemetry`,
      `/v1/dev/${DEVICE}/telemetry`,
      `v1/dev/${"A".repeat(65)}/telemetry`,
      `$share/obda/v1/dev/${DEVICE}/telemetry`,
    ];
    for (const t of bad) {
      expect(BRIDGE_TOPIC_RE.test(t)).toBe(false);
      transport.deliver(t, sample(app));
    }
    await settle();
    expect(bridge.takeStats()).toEqual({ bad_topic: bad.length });
    expect(app.repos.telemetry.dump()).toEqual([]);
  });

  it("counts rejections by reason and logs counters only, never ids or payloads", async () => {
    const { app, transport, bridge } = await setup();
    transport.deliver(topic(DEVICE, "telemetry"), "not json");
    transport.deliver(topic(DEVICE, "telemetry"), sample(app, { v: 2 }));
    transport.deliver(topic(DEVICE, "telemetry"), sample(app));
    await settle();
    bridge.logStats();
    const line = app.logger.entries.find((e) => e.message === "mqtt bridge stats");
    expect(line?.fields).toEqual({ malformed: 1, schema: 1, accepted: 1 });
    // (Other services log the device id on purpose, e.g. "device registered"; the bridge never does.)
    const bridgeLines = app.logger.entries.filter((e) => e.message.startsWith("mqtt bridge"));
    expect(JSON.stringify(bridgeLines)).not.toContain(DEVICE);
    expect(JSON.stringify(bridgeLines)).not.toContain("not json");
    // Counters were reset: nothing new, nothing logged.
    const before = app.logger.entries.length;
    bridge.logStats();
    expect(app.logger.entries.length).toBe(before);
  });

  it("drops messages beyond the in-flight limit instead of queueing them", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: TelemetryIngest = {
      ingestTelemetry: async (): Promise<IngestResult> => {
        await gate;
        return { accepted: true, alerts: [] };
      },
      ingestEvent: async (): Promise<IngestResult> => ({ accepted: true, alerts: [] }),
    };
    const transport = new FakeMqttTransport();
    const bridge = new MqttBridge({
      transport,
      ingest: slow,
      clock: new ManualClock(),
      logger: new RecordingLogger(),
      options: { sharedGroup: "obda", maxInFlight: 2 },
    });
    await bridge.start();
    for (let i = 0; i < 5; i++) transport.deliver(topic(DEVICE, "telemetry"), "{}");
    release();
    await settle();
    await settle();
    expect(bridge.takeStats()).toEqual({ overloaded: 3, accepted: 2 });
  });

  it("counts a failing store as an error and logs its name at most once a minute", async () => {
    const failing: TelemetryIngest = {
      ingestTelemetry: () => Promise.reject(new TypeError("connection refused to db.internal")),
      ingestEvent: () => Promise.reject(new TypeError("connection refused to db.internal")),
    };
    const transport = new FakeMqttTransport();
    const logger = new RecordingLogger();
    const clock = new ManualClock();
    const bridge = new MqttBridge({ transport, ingest: failing, clock, logger });
    await bridge.start();
    transport.deliver(topic(DEVICE, "telemetry"), "{}");
    transport.deliver(topic(DEVICE, "event"), "{}");
    await settle();
    clock.advance(60_000);
    transport.deliver(topic(DEVICE, "telemetry"), "{}");
    await settle();
    expect(bridge.takeStats()).toEqual({ error: 3 });
    const errors = logger.entries.filter((e) => e.level === "error");
    expect(errors).toHaveLength(2);
    expect(errors[0]?.fields).toEqual({ error: "TypeError" });
    expect(logger.text()).not.toContain("db.internal");
  });

  it("stops: waits for messages in progress and ignores later ones", async () => {
    const { app, transport, bridge } = await setup();
    transport.deliver(topic(DEVICE, "telemetry"), sample(app));
    await bridge.stop();
    expect(transport.started).toBe(false);
    expect(app.repos.telemetry.dump()).toHaveLength(1);
    bridge.receive({ topic: topic(DEVICE, "telemetry"), payload: new TextEncoder().encode(sample(app)) });
    await settle();
    expect(app.repos.telemetry.dump()).toHaveLength(1);
  });

  it("fails to start when the broker refuses, and can be started again", async () => {
    const transport = new FakeMqttTransport();
    transport.failStart = new Error("subscription refused");
    const app = createTestApp();
    const bridge = new MqttBridge({
      transport,
      ingest: app.services.telemetry,
      clock: app.clock,
      logger: app.logger,
    });
    await expect(bridge.start()).rejects.toThrow("subscription refused");
    transport.failStart = null;
    await bridge.start();
    expect(transport.started).toBe(true);
  });
});
