import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LogAlertNotifier } from "../src/adapters/alert-notifier.js";
import { DEFAULT_ALERT_THRESHOLDS } from "../src/alerts/rules.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import { TELEMETRY_TIMESCALE_SQL } from "../src/telemetry/timescale.js";
import { PHONE_A, type TestApp, createTestApp, errorCode, login } from "./helpers.js";

const DEVICE = "OBDA0000000001";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function claimed(locationConsent = true) {
  const app = createTestApp();
  const a = await login(app, PHONE_A);
  const car = await app.services.vehicles.create(a.userId, { name: "Car" });
  await app.services.devices.register({
    deviceId: DEVICE,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    claimCode: normalizeClaimCode("7K3M-9QX2-H4TB"),
  });
  const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
  await app.api.claimDevice(auth, {
    deviceId: DEVICE,
    claimCode: "7K3M9QX2H4TB",
    vehicleId: car.id,
    locationConsent,
  });
  return { app, auth, car, userId: a.userId };
}

const nowS = (app: TestApp) => Math.floor(app.clock.now() / 1000);

function msg(app: TestApp, over: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, ts: nowS(app), pwr: "STANDBY", vbat_mv: 12_600, ign: false, ...over });
}

async function reason(app: TestApp, payload: string | Uint8Array, deviceId = DEVICE): Promise<string> {
  const r = await app.services.telemetry.ingestTelemetry(deviceId, payload);
  return r.accepted ? "accepted" : r.reason;
}

describe("telemetry ingest", () => {
  it("stores a valid sample and serves it as the latest state", async () => {
    const { app, auth } = await claimed();
    const payload = msg(app, {
      pwr: "DRIVING",
      vbat_mv: 14_100,
      ign: true,
      lat_e7: 479_184_500,
      lon_e7: 1_069_175_800,
      spd_kmh: 42,
      dtc: ["P0420", "P0420"],
      coolant_c: 90,
      motion: false,
    });
    const r = await app.services.telemetry.ingestTelemetry(DEVICE, new TextEncoder().encode(payload));
    expect(r.accepted).toBe(true);
    expect((await app.api.latestTelemetry(auth, DEVICE)).point).toEqual({
      ts: nowS(app) * 1000,
      receivedAt: app.clock.now(),
      powerState: "DRIVING",
      batteryMv: 14_100,
      ignition: true,
      location: { latE7: 479_184_500, lonE7: 1_069_175_800 },
      speedKmh: 42,
      dtcs: ["P0420"],
      motion: false,
      coolantC: 90,
    });
    expect((await app.api.getDevice(auth, DEVICE)).lastSeenAt).toBe(app.clock.now());
  });

  it("drops the position without location consent", async () => {
    const { app, auth } = await claimed(false);
    await app.services.telemetry.ingestTelemetry(
      DEVICE,
      msg(app, { lat_e7: 479_184_500, lon_e7: 1_069_175_800 }),
    );
    expect((await app.api.latestTelemetry(auth, DEVICE)).point?.location).toBeNull();
    expect(JSON.stringify(app.repos.telemetry.dump())).not.toContain("479184500");
  });

  it("refuses malformed, oversized and out-of-schema messages", async () => {
    const { app } = await claimed();
    expect(await reason(app, "{not json")).toBe("malformed");
    expect(await reason(app, new Uint8Array([0x7b, 0xff, 0x7d]))).toBe("malformed");
    expect(await reason(app, " ".repeat(app.config.devices.telemetryMaxBytes + 1))).toBe("too_large");
    expect(await reason(app, msg(app, { extra: 1 }))).toBe("schema");
    expect(await reason(app, msg(app, { v: 2 }))).toBe("schema");
    expect(await reason(app, msg(app, { pwr: "PARTY" }))).toBe("schema");
    expect(await reason(app, msg(app, { vbat_mv: 12.6 }))).toBe("schema");
    expect(await reason(app, msg(app, { vbat_mv: -1 }))).toBe("schema");
    expect(await reason(app, msg(app, { lat_e7: 900_000_001, lon_e7: 0 }))).toBe("schema");
    expect(await reason(app, msg(app, { lat_e7: 479_184_500 }))).toBe("schema");
    expect(await reason(app, msg(app, { spd_kmh: 401 }))).toBe("schema");
    expect(await reason(app, msg(app, { dtc: ["X1234"] }))).toBe("schema");
    expect(await reason(app, msg(app, { dtc: Array.from({ length: 65 }, () => "P0420") }))).toBe("schema");
    expect(await reason(app, msg(app, { coolant_c: 300 }))).toBe("schema");
    expect(await reason(app, "null")).toBe("schema");
    expect(app.repos.telemetry.dump()).toEqual([]);
  });

  it("refuses unknown, unclaimed and inactive devices and bad ids", async () => {
    const { app } = await claimed();
    expect(await reason(app, msg(app), "OBDA9999999999")).toBe("unknown_device");
    expect(await reason(app, msg(app), "../etc")).toBe("invalid_device_id");
    await app.services.devices.register({
      deviceId: "OBDA0000000002",
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: "BBBBBBBBBBBB",
    });
    expect(await reason(app, msg(app), "OBDA0000000002")).toBe("unclaimed");
    await app.services.devices.setStatus(DEVICE, "suspended");
    expect(await reason(app, msg(app))).toBe("inactive");
  });

  it("checks device time against the server clock and the claim time", async () => {
    const { app } = await claimed();
    const policy = app.config.devices;
    // Buffered after the claim: fine.
    app.clock.advance(DAY);
    expect(await reason(app, msg(app, { ts: nowS(app) - 60 }))).toBe("accepted");
    expect(await reason(app, msg(app, { ts: nowS(app) + policy.telemetryMaxClockAheadMs / 1000 + 1 }))).toBe(
      "clock_ahead",
    );
    // From before the claim (an earlier owner's buffer): never stored for this owner.
    expect(await reason(app, msg(app, { ts: nowS(app) - DAY / 1000 - 1 }))).toBe("before_claim");
    app.clock.advance(policy.telemetryMaxBacklogMs);
    expect(await reason(app, msg(app, { ts: nowS(app) - policy.telemetryMaxBacklogMs / 1000 - 1 }))).toBe(
      "too_old",
    );
  });

  it("rate-limits each device", async () => {
    const { app } = await claimed();
    const max = app.config.devices.telemetryMaxMessagesPerMinute;
    for (let i = 0; i < max; i++) expect(await reason(app, msg(app))).toBe("accepted");
    expect(await reason(app, msg(app))).toBe("rate_limited");
    // Rejected messages count too, so a broken device cannot keep the store busy.
    app.clock.advance(MINUTE);
    for (let i = 0; i < max; i++) await reason(app, "{");
    expect(await reason(app, msg(app))).toBe("rate_limited");
  });

  it("logs nothing per message", async () => {
    const { app } = await claimed();
    const before = app.logger.entries.length;
    await reason(app, msg(app));
    await reason(app, "{bad");
    expect(app.logger.entries.length).toBe(before);
  });
});

describe("telemetry range queries", () => {
  it("pages forward with a cursor and caps the span and page size", async () => {
    const { app, auth } = await claimed();
    const start = app.clock.now();
    for (let i = 0; i < 5; i++) {
      app.clock.advance(MINUTE);
      await app.services.telemetry.ingestTelemetry(DEVICE, msg(app, { vbat_mv: 12_600 + i }));
    }
    // Two samples with the same second: the cursor keeps them apart.
    await app.services.telemetry.ingestTelemetry(DEVICE, msg(app, { vbat_mv: 13_000 }));

    const p1 = await app.api.telemetryRange(auth, DEVICE, { from: String(start), limit: "4" });
    expect(p1.points.map((p) => p.batteryMv)).toEqual([12_600, 12_601, 12_602, 12_603]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await app.api.telemetryRange(auth, DEVICE, {
      from: String(start),
      limit: "4",
      cursor: p1.nextCursor,
    });
    expect(p2.points.map((p) => p.batteryMv)).toEqual([12_604, 13_000]);
    expect(p2.nextCursor).toBeNull();

    // Default window: the last day, up to the newest accepted device time.
    expect((await app.api.telemetryRange(auth, DEVICE, {})).points).toHaveLength(6);
    expect(
      (
        await app.api.telemetryRange(auth, DEVICE, {
          from: String(start),
          to: String(start + 2 * MINUTE + 1),
        })
      ).points,
    ).toHaveLength(2);

    expect(await errorCode(app.api.telemetryRange(auth, DEVICE, { from: "10", to: "5" }))).toBe(
      "400 invalid_range",
    );
    expect(
      await errorCode(
        app.api.telemetryRange(auth, DEVICE, { from: "0", to: String(app.config.devices.rangeMaxMs + 1) }),
      ),
    ).toBe("400 range_too_long");
    expect(await errorCode(app.api.telemetryRange(auth, DEVICE, { limit: "1001" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.telemetryRange(auth, DEVICE, { cursor: "1;DROP" }))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.telemetryRange(auth, DEVICE, { evil: "1" }))).toBe("400 invalid_request");
  });

  it("retention deletes old telemetry and alerts", async () => {
    const { app, auth } = await claimed();
    await app.services.telemetry.ingestTelemetry(DEVICE, msg(app, { vbat_mv: 11_000 }));
    expect(await app.api.listAlerts(auth, DEVICE, {})).toHaveLength(1);
    app.clock.advance(app.config.devices.telemetryRetentionMs + 1);
    expect(await app.services.telemetry.purgeExpired()).toEqual({ telemetry: 1, alerts: 1 });
    expect((await app.api.latestTelemetry(auth, DEVICE)).point).toBeNull();
    expect(await app.api.listAlerts(auth, DEVICE, {})).toEqual([]);
  });
});

describe("alerts from telemetry", () => {
  it("raises, stores and notifies alerts, without personal data in logs", async () => {
    const { app, auth, car, userId } = await claimed();
    const r = await app.services.telemetry.ingestTelemetry(
      DEVICE,
      msg(app, { vbat_mv: 12_100, dtc: ["P0301"], lat_e7: 479_184_500, lon_e7: 1_069_175_800 }),
    );
    expect(r.accepted && r.alerts.map((a) => a.type).sort()).toEqual(["battery_low", "new_dtc"]);
    expect(app.notifier.sent.map((a) => a.type).sort()).toEqual(["battery_low", "new_dtc"]);
    expect(app.notifier.sent[0]).toMatchObject({ userId, vehicleId: car.id, deviceId: DEVICE });

    const list = await app.api.listAlerts(auth, DEVICE, {});
    expect(list.map((a) => a.type).sort()).toEqual(["battery_low", "new_dtc"]);
    expect(list[0]).not.toHaveProperty("userId");
    expect(JSON.stringify(list)).not.toContain("479184500");
    expect(await errorCode(app.api.listAlerts(auth, DEVICE, { limit: "0" }))).toBe("400 invalid_request");

    // The same state again: nothing new.
    app.clock.advance(MINUTE);
    const again = await app.services.telemetry.ingestTelemetry(
      DEVICE,
      msg(app, { vbat_mv: 12_150, dtc: ["P0301"] }),
    );
    expect(again.accepted && again.alerts).toEqual([]);
  });

  it("the default log notifier logs alert id, type and severity only", async () => {
    const { app } = await claimed();
    const alert = {
      id: "00000000-0000-4000-8000-000000000001",
      deviceId: DEVICE,
      bindingId: "b",
      userId: "u-secret",
      vehicleId: "v-secret",
      type: "new_dtc" as const,
      severity: "warning" as const,
      at: 1,
      createdAt: 1,
      details: { codes: ["P0301"] },
    };
    await new LogAlertNotifier(app.logger).notify(alert);
    const last = app.logger.entries[app.logger.entries.length - 1];
    expect(last?.fields).toEqual({ alertId: alert.id, type: "new_dtc", severity: "warning" });
  });

  it("keeps the alert when the notifier fails", async () => {
    const { app, auth } = await claimed();
    app.notifier.failNext = 1;
    await app.services.telemetry.ingestTelemetry(DEVICE, msg(app, { vbat_mv: 11_000 }));
    expect(await app.api.listAlerts(auth, DEVICE, {})).toHaveLength(1);
    expect(app.logger.text()).toContain("alert notification failed");
    expect(app.logger.text()).not.toContain("simulated");
  });

  it("battery disconnected (last gasp) arrives as a device event", async () => {
    const { app, auth } = await claimed();
    const r = await app.services.telemetry.ingestEvent(
      DEVICE,
      JSON.stringify({ v: 1, ts: nowS(app), type: "last_gasp", vbat_mv: 8_000 }),
    );
    expect(r.accepted && r.alerts.map((a) => a.type)).toEqual(["battery_disconnected"]);
    expect((await app.api.listAlerts(auth, DEVICE, {}))[0]?.severity).toBe("critical");
    const bad = await app.services.telemetry.ingestEvent(
      DEVICE,
      JSON.stringify({ v: 1, ts: nowS(app), type: "boom" }),
    );
    expect(bad).toEqual({ accepted: false, reason: "schema" });
  });

  it("the offline sweep alerts once for a silent device", async () => {
    const { app, auth } = await claimed();
    await app.services.telemetry.ingestTelemetry(DEVICE, msg(app, { pwr: "STANDBY" }));
    app.clock.advance(DEFAULT_ALERT_THRESHOLDS.offlineActiveMs - 1);
    expect(await app.services.alerts.sweepOffline()).toEqual([]);
    app.clock.advance(1);
    expect((await app.services.alerts.sweepOffline()).map((a) => a.type)).toEqual(["device_offline"]);
    expect(await app.services.alerts.sweepOffline()).toEqual([]);
    expect((await app.api.listAlerts(auth, DEVICE, {}))[0]?.type).toBe("device_offline");
  });
});

describe("TimescaleDB schema", () => {
  it("keeps sql/001_telemetry_timescale.sql equal to the constant", async () => {
    const file = await readFile(
      fileURLToPath(new URL("../sql/001_telemetry_timescale.sql", import.meta.url)),
      "utf8",
    );
    expect(file).toBe(TELEMETRY_TIMESCALE_SQL);
    expect(TELEMETRY_TIMESCALE_SQL).toContain("create_hypertable('device_telemetry', 'ts'");
    // Mirrors the default retention (SECURITY.md §6).
    expect(TELEMETRY_TIMESCALE_SQL).toContain("INTERVAL '90 days'");
  });
});
