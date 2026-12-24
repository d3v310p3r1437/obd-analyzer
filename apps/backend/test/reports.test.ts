import { describe, expect, it } from "vitest";
import type { TestApp } from "./helpers.js";
import { PHONE_A, PHONE_B, createTestApp, errorCode, login, uuid } from "./helpers.js";

const VIN = "JTDKB20U093123456";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function reportInput(overrides: Record<string, unknown> = {}) {
  return {
    generatedAt: Date.UTC(2026, 0, 1),
    title: "Full scan",
    vinMasked: "***********123456",
    summary: { totalCodes: 1, worstSeverity: 2, mil: true, reportedDtcCount: 1 },
    content: {
      dtcs: [{ code: "P0420", note: `seen on ${VIN}` }],
      vehicle: { vin: VIN, make: "Toyota" },
    },
    ...overrides,
  };
}

async function upload(app: TestApp, accessToken: string, body: unknown) {
  const auth = await app.api.authenticate(`Bearer ${accessToken}`);
  return { auth, report: await app.api.createReport(auth, body) };
}

describe("reports", () => {
  it("uploads JSON, masks VIN-like values, lists, gets and deletes", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput());
    expect(report.sizeBytes).toBeGreaterThan(0);

    const full = await app.api.getReport(auth, report.id);
    const text = JSON.stringify(full);
    expect(text).not.toContain(VIN);
    expect(text).toContain("***********123456");
    expect(JSON.stringify(app.repos.records.dump())).not.toContain(VIN);

    expect((await app.api.listReports(auth, {})).map((r) => r.id)).toEqual([report.id]);
    await app.api.deleteReport(auth, report.id);
    expect(await errorCode(app.api.getReport(auth, report.id))).toBe("404 not_found");
    expect(await app.api.listReports(auth, {})).toEqual([]);
  });

  it("refuses unmasked VINs in vinMasked, unknown fields, and oversized content", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    expect(await errorCode(app.api.createReport(auth, reportInput({ vinMasked: VIN })))).toBe(
      "400 invalid_request",
    );
    expect(await errorCode(app.api.createReport(auth, reportInput({ ownerId: "x" })))).toBe(
      "400 invalid_request",
    );
    const big = { blob: Array.from({ length: 20 }, () => "x".repeat(15_000)) };
    expect(await errorCode(app.api.createReport(auth, reportInput({ content: big })))).toBe(
      "413 report_too_large",
    );
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(await errorCode(app.api.createReport(auth, reportInput({ content: deep })))).toBe(
      "400 invalid_request",
    );
  });

  it("a report may reference only the owner's live vehicle", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const b = await login(app, PHONE_B);
    const bVehicle = await app.services.vehicles.create(b.userId, { name: "B" });
    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    expect(await errorCode(app.api.createReport(auth, reportInput({ vehicleId: bVehicle.id })))).toBe(
      "400 unknown_vehicle",
    );
    const aVehicle = await app.services.vehicles.create(a.userId, {
      name: "A",
      make: "Toyota",
      model: "Prius",
    });
    const r = await app.api.createReport(auth, reportInput({ vehicleId: aVehicle.id }));
    expect((await app.api.listReports(auth, { vehicleId: aVehicle.id })).map((x) => x.id)).toEqual([r.id]);
    expect(await app.api.listReports(auth, { vehicleId: uuid(77) })).toEqual([]);
  });

  it("isolates owners for reports and share links", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const b = await login(app, PHONE_B);
    const { report } = await upload(app, a.tokens.accessToken, reportInput());
    const link = await app.services.reports.createShareLink(a.userId, report.id, {});
    const bAuth = await app.api.authenticate(`Bearer ${b.tokens.accessToken}`);

    expect(await app.api.listReports(bAuth, {})).toEqual([]);
    expect(await errorCode(app.api.getReport(bAuth, report.id))).toBe("404 not_found");
    expect(await errorCode(app.api.deleteReport(bAuth, report.id))).toBe("404 not_found");
    expect(await errorCode(app.api.createShareLink(bAuth, report.id, {}))).toBe("404 not_found");
    expect(await errorCode(app.api.listShareLinks(bAuth, report.id))).toBe("404 not_found");
    expect(await errorCode(app.api.revokeShareLink(bAuth, report.id, link.id))).toBe("404 not_found");
    // A's link still works.
    expect((await app.api.viewShared(link.token)).report.title).toBe("Full scan");
  });
});

describe("share links", () => {
  it("gives a read-only, VIN-masked view without owner data, stored as a hash", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const vehicle = await app.services.vehicles.create(a.userId, {
      name: "Grandpa's car",
      vin: VIN,
      make: "Toyota",
      model: "Prius",
      year: 2009,
    });
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput({ vehicleId: vehicle.id }));
    const link = await app.api.createShareLink(auth, report.id, {});
    expect(link.token).toMatch(/^sh_[A-Za-z0-9_-]{43}$/);
    expect(link.expiresAt - link.createdAt).toBe(7 * DAY);

    const view = await app.api.viewShared(link.token);
    expect(view.vehicle).toEqual({ make: "Toyota", model: "Prius", year: 2009 });
    const text = JSON.stringify(view);
    expect(text).not.toContain(VIN);
    expect(text).not.toContain(a.userId);
    expect(text).not.toContain(vehicle.id);
    expect(text).not.toContain("Grandpa");
    expect(JSON.stringify(await app.api.listShareLinks(auth, report.id))).not.toContain(link.token);
  });

  it("expires", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput());
    const link = await app.api.createShareLink(auth, report.id, { ttlSeconds: 3600 });
    app.clock.advance(HOUR - 1);
    await app.api.viewShared(link.token);
    app.clock.advance(1);
    expect(await errorCode(app.api.viewShared(link.token))).toBe("404 not_found");
    expect(await errorCode(app.api.createShareLink(auth, report.id, { ttlSeconds: 31 * 24 * 3600 }))).toBe(
      "400 ttl_too_long",
    );
  });

  it("can be revoked, and dies with its report", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput());
    const l1 = await app.api.createShareLink(auth, report.id, {});
    const l2 = await app.api.createShareLink(auth, report.id, {});
    await app.api.revokeShareLink(auth, report.id, l1.id);
    expect(await errorCode(app.api.viewShared(l1.token))).toBe("404 not_found");
    await app.api.viewShared(l2.token);
    await app.api.deleteReport(auth, report.id);
    expect(await errorCode(app.api.viewShared(l2.token))).toBe("404 not_found");
  });

  it("never shows a full VIN or chassis number, in any case or field", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const vehicle = await app.services.vehicles.create(a.userId, {
      name: "Prius zvw30-1234567",
      make: "Toyota",
    });
    expect(vehicle.name).toBe("Prius *******234567");
    const body = reportInput({
      vehicleId: vehicle.id,
      title: `Scan ${VIN.toLowerCase()}`,
      content: {
        note: `seen on ${VIN.toLowerCase()}`,
        vehicle: { chassis: { raw: "zvw30-1234567" }, frame_no: ["ZVW30-1234567"] },
      },
    });
    const { auth, report } = await upload(app, a.tokens.accessToken, body);
    expect(report.title).toBe("Scan ***********123456");
    const link = await app.api.createShareLink(auth, report.id, {});
    const text = JSON.stringify(await app.api.viewShared(link.token)).toUpperCase();
    expect(text).not.toContain(VIN);
    expect(text).not.toContain("1234567");
    // A share view shows the last 4 characters only, everywhere (the owner's own copy keeps the last 6).
    expect(text).not.toContain("123456");
    expect(text).not.toContain("234567");
    expect(text).toContain("SCAN *************3456");
    expect(text).toContain("*********4567");
    expect((await app.api.getReport(auth, report.id)).title).toBe("Scan ***********123456");
    expect(JSON.stringify(app.repos.records.dump()).toUpperCase()).not.toContain(VIN);
    expect(JSON.stringify(app.repos.records.dump())).not.toContain("1234567");
  });

  it("a share view shows the report's masked VIN with the last 4 characters only", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput());
    const link = await app.api.createShareLink(auth, report.id, {});
    expect((await app.api.viewShared(link.token)).report.vinMasked).toBe("*************3456");
    expect((await app.api.getReport(auth, report.id)).vinMasked).toBe("***********123456");
  });

  it("the retention job deletes links ended more than 30 days ago", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const { auth, report } = await upload(app, a.tokens.accessToken, reportInput());
    const revoked = await app.api.createShareLink(auth, report.id, {});
    await app.api.revokeShareLink(auth, report.id, revoked.id);
    const expiring = await app.api.createShareLink(auth, report.id, {});
    app.clock.advance(31 * DAY);
    const live = await app.api.createShareLink(auth, report.id, {});
    // `expiring` ended 7 days after it was made: only 24 days ago.
    expect(await app.services.reports.purgeEndedLinks(30 * DAY)).toBe(1);
    expect((await app.api.listShareLinks(auth, report.id)).map((l) => l.id).sort()).toEqual(
      [expiring.id, live.id].sort(),
    );
    app.clock.advance(7 * DAY);
    expect(await app.services.reports.purgeEndedLinks(30 * DAY)).toBe(1);
    expect((await app.api.listShareLinks(auth, report.id)).map((l) => l.id)).toEqual([live.id]);
  });

  it("unknown and malformed tokens look the same as revoked ones", async () => {
    const app = createTestApp();
    expect(await errorCode(app.api.viewShared(`sh_${"A".repeat(43)}`))).toBe("404 not_found");
    expect(await errorCode(app.api.viewShared("x"))).toBe("404 not_found");
  });
});
