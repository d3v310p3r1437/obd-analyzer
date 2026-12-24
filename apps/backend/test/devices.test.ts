import { describe, expect, it } from "vitest";
import { NoneCertificateIssuer } from "../src/adapters/certificate-issuer.js";
import { createServices } from "../src/app.js";
import { ConfigError, loadConfig } from "../src/config.js";
import {
  CLAIM_CODE_ALPHABET,
  claimCodeSchema,
  generateClaimCode,
  normalizeClaimCode,
} from "../src/devices/claim-code.js";
import type { CertificateIssuer, IssuedCertificate } from "../src/ports/devices.js";
import { OutboxSmsSender } from "../src/adapters/sms.js";
import {
  PHONE_A,
  PHONE_B,
  TEST_SECRET,
  type TestApp,
  createTestApp,
  errorCode,
  login,
  testConfig,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const CODE = "7K3M-9QX2-H4TB";
const HOUR = 60 * 60 * 1000;

async function setup(app: TestApp = createTestApp()) {
  const a = await login(app, PHONE_A);
  const b = await login(app, PHONE_B);
  const carA = await app.services.vehicles.create(a.userId, { name: "A car" });
  const carA2 = await app.services.vehicles.create(a.userId, { name: "A second car" });
  const carB = await app.services.vehicles.create(b.userId, { name: "B car" });
  await app.services.devices.register({
    deviceId: DEVICE,
    hardwareRev: "revA",
    firmwareVersion: "0.1.0",
    claimCode: normalizeClaimCode(CODE),
  });
  const authA = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
  const authB = await app.api.authenticate(`Bearer ${b.tokens.accessToken}`);
  return { app, a, b, carA, carA2, carB, authA, authB };
}

const claimBody = (vehicleId: string, over: Record<string, unknown> = {}) => ({
  deviceId: DEVICE,
  claimCode: CODE,
  vehicleId,
  locationConsent: true,
  ...over,
});

describe("claim codes", () => {
  it("are 12 Crockford base32 symbols from the CSPRNG, printed in groups", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = generateClaimCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      seen.add(code);
    }
    expect(seen.size).toBe(200);
    expect(CLAIM_CODE_ALPHABET).toHaveLength(32);
  });

  it("normalize the way people type them", () => {
    expect(normalizeClaimCode(" 7k3m-9qx2 h4tb ")).toBe("7K3M9QX2H4TB");
    // Crockford: O reads as 0, I and L as 1.
    expect(normalizeClaimCode("oIl0")).toBe("0110");
    expect(claimCodeSchema.safeParse("7K3M-9QX2-H4TB").success).toBe(true);
    expect(claimCodeSchema.safeParse("7K3M-9QX2-H4T").success).toBe(false);
    expect(claimCodeSchema.safeParse("7K3M-9QX2-H4TU").success).toBe(false);
  });
});

describe("device registry and claim", () => {
  it("stores only a keyed hash of the claim code and never returns it", async () => {
    const { app, authA, carA } = await setup();
    const view = await app.api.claimDevice(authA, claimBody(carA.id));
    expect(view).toEqual({
      id: DEVICE,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      status: "active",
      vehicleId: carA.id,
      locationConsent: true,
      claimedAt: app.clock.now(),
      lastSeenAt: null,
      certificateExpiresAt: null,
    });
    const everything = JSON.stringify([app.repos.devices.dump(), app.logger.entries, view]);
    expect(everything).not.toContain("7K3M9QX2H4TB");
    expect(everything).not.toContain(CODE);
    expect(JSON.stringify(view)).not.toContain("claimCodeHash");
    expect(await app.api.listDevices(authA)).toEqual([view]);
    expect(await app.api.getDevice(authA, DEVICE)).toEqual(view);
  });

  it("refuses a duplicate registration", async () => {
    const { app } = await setup();
    expect(
      await errorCode(
        app.services.devices.register({
          deviceId: DEVICE,
          hardwareRev: "revA",
          firmwareVersion: "0.1.0",
          claimCode: "AAAAAAAAAAAA",
        }),
      ),
    ).toBe("409 device_exists");
  });

  it("answers an unknown device, a wrong code and a locked device the same way", async () => {
    const { app, authA, carA } = await setup();
    expect(
      await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { deviceId: "OBDA9999999999" }))),
    ).toBe("400 invalid_claim");
    expect(
      await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { claimCode: "AAAA-AAAA-AAAA" }))),
    ).toBe("400 invalid_claim");
    // Failures are counted per user and device by the rate limiter, not on the shared device record.
    expect(app.repos.devices.dump()[0]?.claimFailures).toBe(0);
  });

  it("locks a user out of a device after repeated wrong codes, even for the right code", async () => {
    const { app, authA, carA } = await setup();
    const max = app.config.devices.claimMaxFailures;
    for (let i = 0; i < max; i++) {
      expect(
        await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { claimCode: "AAAA-AAAA-AAAA" }))),
      ).toBe("400 invalid_claim");
    }
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carA.id)))).toBe("400 invalid_claim");
    expect(app.logger.text()).toContain("device claim locked");
    app.clock.advance(app.config.devices.claimLockMs);
    const view = await app.api.claimDevice(authA, claimBody(carA.id));
    expect(view.vehicleId).toBe(carA.id);
  });

  it("someone else's wrong codes do not lock the owner out", async () => {
    const { app, authA, authB, carA, carB } = await setup();
    const max = app.config.devices.claimMaxFailures;
    for (let i = 0; i < max + 2; i++) {
      await errorCode(app.api.claimDevice(authB, claimBody(carB.id, { claimCode: "AAAA-AAAA-AAAA" })));
    }
    expect(await errorCode(app.api.claimDevice(authB, claimBody(carB.id)))).toBe("400 invalid_claim");
    // The owner, holding the printed code, still claims at once.
    const view = await app.api.claimDevice(authA, claimBody(carA.id));
    expect(view.vehicleId).toBe(carA.id);
  });

  it("allows the right code after fewer wrong ones than the lock", async () => {
    const { app, authA, carA } = await setup();
    for (let i = 0; i < app.config.devices.claimMaxFailures - 1; i++) {
      await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { claimCode: "AAAA-AAAA-AAAA" })));
    }
    expect((await app.api.claimDevice(authA, claimBody(carA.id))).vehicleId).toBe(carA.id);
  });

  it("limits claim attempts per user", async () => {
    const { app, authA, carA } = await setup();
    for (let i = 0; i < app.config.devices.claimMaxAttemptsPerUserPerHour; i++) {
      await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { deviceId: `OBDA-X${i}` })));
    }
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carA.id)))).toBe("429 rate_limited");
    app.clock.advance(HOUR);
    await app.api.claimDevice(authA, claimBody(carA.id));
  });

  it("binds only to the caller's own live vehicle, one device per vehicle", async () => {
    const { app, authA, carA, carB } = await setup();
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carB.id)))).toBe("404 vehicle_not_found");
    await app.services.devices.register({
      deviceId: "OBDA0000000002",
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: "BBBBBBBBBBBB",
    });
    await app.api.claimDevice(authA, claimBody(carA.id));
    expect(
      await errorCode(
        app.api.claimDevice(
          authA,
          claimBody(carA.id, { deviceId: "OBDA0000000002", claimCode: "BBBB-BBBB-BBBB" }),
        ),
      ),
    ).toBe("409 vehicle_has_device");
  });

  it("cannot take a device that someone owns, even with the right code", async () => {
    const { app, authA, authB, carA, carB } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    expect(await errorCode(app.api.claimDevice(authB, claimBody(carB.id)))).toBe("409 already_claimed");
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carA.id)))).toBe("409 already_claimed");
  });

  it("refuses suspended and retired devices", async () => {
    const { app, authA, carA } = await setup();
    await app.services.devices.setStatus(DEVICE, "suspended");
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carA.id)))).toBe("409 device_unavailable");
  });

  it("validates input", async () => {
    const { app, authA, carA } = await setup();
    expect(await errorCode(app.api.claimDevice(authA, { ...claimBody(carA.id), userId: "x" }))).toBe(
      "400 invalid_request",
    );
    const { locationConsent: _omit, ...noConsent } = claimBody(carA.id);
    expect(await errorCode(app.api.claimDevice(authA, noConsent))).toBe("400 invalid_request");
    expect(await errorCode(app.api.claimDevice(authA, claimBody(carA.id, { deviceId: "OBDA|1" })))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.getDevice(authA, "bad id!"))).toBe("400 invalid_id");
    expect(await errorCode(app.api.updateDevice(authA, DEVICE, {}))).toBe("400 invalid_request");
  });
});

describe("ownership", () => {
  it("isolates owners: another user sees a 404 for everything", async () => {
    const { app, authA, authB, carA, carB } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    expect(await app.api.listDevices(authB)).toEqual([]);
    expect(await errorCode(app.api.getDevice(authB, DEVICE))).toBe("404 not_found");
    expect(await errorCode(app.api.updateDevice(authB, DEVICE, { vehicleId: carB.id }))).toBe(
      "404 not_found",
    );
    expect(await errorCode(app.step.unbindDevice(authB, DEVICE))).toBe("404 not_found");
    expect(await errorCode(app.api.latestTelemetry(authB, DEVICE))).toBe("404 not_found");
    expect(await errorCode(app.api.telemetryRange(authB, DEVICE, {}))).toBe("404 not_found");
    expect(await errorCode(app.api.listAlerts(authB, DEVICE, {}))).toBe("404 not_found");
    // The same answer as for a device that does not exist.
    expect(await errorCode(app.api.getDevice(authB, "OBDA9999999999"))).toBe("404 not_found");
  });

  it("moves the device between the owner's vehicles", async () => {
    const { app, authA, carA, carA2, carB } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    const moved = await app.api.updateDevice(authA, DEVICE, { vehicleId: carA2.id });
    expect(moved.vehicleId).toBe(carA2.id);
    expect(await errorCode(app.api.updateDevice(authA, DEVICE, { vehicleId: carB.id }))).toBe(
      "404 vehicle_not_found",
    );
  });

  it("shows no vehicle once the vehicle was deleted", async () => {
    const { app, a, authA, carA } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    await app.services.vehicles.delete(a.userId, carA.id);
    expect((await app.api.getDevice(authA, DEVICE)).vehicleId).toBeNull();
  });

  it("unbind ends the ownership, bumps the key epoch, and the next owner starts empty", async () => {
    const { app, authA, authB, carA, carB } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    const now = Math.floor(app.clock.now() / 1000);
    const r = await app.services.telemetry.ingestTelemetry(
      DEVICE,
      JSON.stringify({
        v: 1,
        ts: now,
        pwr: "STANDBY",
        vbat_mv: 12000,
        ign: false,
        lat_e7: 479_000_000,
        lon_e7: 1_069_000_000,
      }),
    );
    expect(r.accepted).toBe(true);
    expect((await app.api.listAlerts(authA, DEVICE, {})).length).toBeGreaterThan(0);
    const epoch = app.repos.devices.dump()[0]?.keyEpoch ?? 0;

    await app.step.unbindDevice(authA, DEVICE);
    expect(await app.api.listDevices(authA)).toEqual([]);
    expect(await errorCode(app.api.getDevice(authA, DEVICE))).toBe("404 not_found");
    expect(app.repos.devices.dump()[0]?.keyEpoch).toBe(epoch + 1);
    expect(app.repos.telemetry.dump()).toEqual([]);
    expect(app.repos.alerts.dump()).toEqual([]);

    // Transfer: the next owner claims with the printed code and sees none of A's data.
    await app.api.claimDevice(authB, claimBody(carB.id, { locationConsent: false }));
    expect((await app.api.latestTelemetry(authB, DEVICE)).point).toBeNull();
    expect(await app.api.listAlerts(authB, DEVICE, {})).toEqual([]);
    expect(await errorCode(app.api.getDevice(authA, DEVICE))).toBe("404 not_found");
  });

  it("withdrawing location consent erases stored positions", async () => {
    const { app, authA, carA } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    const now = Math.floor(app.clock.now() / 1000);
    await app.services.telemetry.ingestTelemetry(
      DEVICE,
      JSON.stringify({
        v: 1,
        ts: now,
        pwr: "DRIVING",
        vbat_mv: 14000,
        ign: true,
        lat_e7: 479_000_000,
        lon_e7: 1_069_000_000,
      }),
    );
    expect((await app.api.latestTelemetry(authA, DEVICE)).point?.location).toEqual({
      latE7: 479_000_000,
      lonE7: 1_069_000_000,
    });
    const view = await app.api.updateDevice(authA, DEVICE, { locationConsent: false });
    expect(view.locationConsent).toBe(false);
    expect((await app.api.latestTelemetry(authA, DEVICE)).point?.location).toBeNull();
    expect(app.repos.telemetry.dump().every((p) => p.latE7 === null && p.lonE7 === null)).toBe(true);
  });

  it("account deletion releases devices and deletes their data; export lists them", async () => {
    const { app, a, authA, carA } = await setup();
    await app.api.claimDevice(authA, claimBody(carA.id));
    const exported = await app.step.exportData(authA);
    expect(exported.devices.map((d) => d.id)).toEqual([DEVICE]);
    await app.step.deleteAccount(authA, { confirm: "DELETE" });
    expect(await app.repos.devices.listByUser(a.userId)).toEqual([]);
    expect(app.repos.devices.dump()[0]?.binding).toBeNull();
  });
});

describe("provisioning", () => {
  const CSR = `-----BEGIN CERTIFICATE REQUEST-----\n${"A".repeat(64)}\n-----END CERTIFICATE REQUEST-----\n`;

  it("the default CA 'none' issues nothing and says it is not configured", async () => {
    const { app } = await setup();
    expect(app.services.issuer.name).toBe("none");
    expect(await errorCode(app.services.devices.issueCertificate(DEVICE, CSR))).toBe("503 not_configured");
    expect(app.repos.devices.dump()[0]?.certificate).toBeNull();
    expect(await errorCode(new NoneCertificateIssuer().revoke())).toBe("503 not_configured");
  });

  it("production refuses DEVICE_CA_PROVIDER=none, in config and in the composition root", () => {
    let problems: string[] = [];
    try {
      loadConfig({ NODE_ENV: "production", SERVER_SECRET: TEST_SECRET });
    } catch (err) {
      if (err instanceof ConfigError) problems = err.problems;
    }
    expect(problems.some((p) => p.startsWith("DEVICE_CA_PROVIDER"))).toBe(true);
    expect(() =>
      createServices(
        { ...testConfig(), env: "production" as const },
        { sms: { name: "real", productionReady: true, sendOtp: async () => undefined } },
      ),
    ).toThrow(/certificate issuer "none" is not production-ready/);
    expect(() => createServices(testConfig(), { sms: new OutboxSmsSender() })).not.toThrow();
  });

  it("records certificate metadata from a configured CA and revokes the previous one", async () => {
    const revoked: string[] = [];
    let n = 0;
    const issuer: CertificateIssuer = {
      name: "fake",
      productionReady: false,
      async issue(req): Promise<IssuedCertificate> {
        n += 1;
        return {
          certificatePem: `CERT for ${req.deviceId}`,
          serialNumber: `serial-${n}`,
          fingerprintSha256: "ab".repeat(32),
          notBefore: 0,
          notAfter: 2_000_000_000_000,
        };
      },
      async revoke(serial) {
        revoked.push(serial);
      },
    };
    const base = createTestApp();
    const services = createServices(base.config, {
      clock: base.clock,
      logger: base.logger,
      sms: base.sms,
      repositories: base.repos,
      certificateIssuer: issuer,
    });
    await services.devices.register({
      deviceId: DEVICE,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: "CCCCCCCCCCCC",
    });
    expect(await services.devices.issueCertificate(DEVICE, CSR)).toEqual({
      certificatePem: `CERT for ${DEVICE}`,
      notAfter: 2_000_000_000_000,
    });
    await services.devices.issueCertificate(DEVICE, CSR);
    expect(revoked).toEqual(["serial-1"]);
    expect(base.repos.devices.dump()[0]?.certificate?.serialNumber).toBe("serial-2");
    await services.devices.setStatus(DEVICE, "retired");
    expect(revoked).toEqual(["serial-1", "serial-2"]);
    await expect(services.devices.issueCertificate(DEVICE, "not a csr")).rejects.toThrow();
    // Logs carry the device id and issuer name only.
    expect(base.logger.text()).not.toContain("CERT for");
  });
});
