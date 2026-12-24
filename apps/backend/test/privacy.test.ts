import { stepUpAccountPurpose, stepUpUnbindPurpose } from "@obda/protocol";
import { describe, expect, it } from "vitest";
import { PHONE_A, PHONE_B, createTestApp, errorCode, login, stepUpProof } from "./helpers.js";

const VIN = "JTDKB20U093123456";
const MINUTE = 60_000;

async function seed(app: ReturnType<typeof createTestApp>, userId: string) {
  const vehicle = await app.services.vehicles.create(userId, { name: "Prius", vin: VIN });
  const report = await app.services.reports.create(userId, {
    vehicleId: vehicle.id,
    generatedAt: Date.UTC(2026, 0, 1),
    title: "Scan",
    vinMasked: "***********123456",
    summary: { totalCodes: 0, worstSeverity: null, mil: false, reportedDtcCount: 0 },
    content: { vin: VIN },
  });
  const link = await app.services.reports.createShareLink(userId, report.id, {});
  return { vehicle, report, link };
}

describe("privacy", () => {
  it("exports all of the user's data without the VIN or the phone number", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A, "phone");
    const b = await login(app, PHONE_B);
    const { vehicle, report, link } = await seed(app, a.userId);
    await seed(app, b.userId);

    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    const data = await app.step.exportData(auth);
    expect(data.user).toEqual({ id: a.userId, phoneMasked: "+976****2233", createdAt: expect.any(Number) });
    expect(data.records.map((r) => r.id).sort()).toEqual([vehicle.id, report.id].sort());
    expect(data.shareLinks.map((l) => l.id)).toEqual([link.id]);
    expect(data.sessions).toHaveLength(1);
    const text = JSON.stringify(data);
    expect(text).not.toContain(VIN);
    expect(text).not.toContain("99112233");
    expect(text).not.toContain(link.token);
    expect(text).not.toContain(b.userId);
  });

  it("deletes the account and everything that belongs to it, and only that", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const b = await login(app, PHONE_B);
    const { link } = await seed(app, a.userId);
    const bSeed = await seed(app, b.userId);

    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    expect(await errorCode(app.step.deleteAccount(auth, {}))).toBe("400 invalid_request");
    await app.step.deleteAccount(auth, { confirm: "DELETE" });

    expect(await errorCode(app.api.authenticate(`Bearer ${a.tokens.accessToken}`))).toBe("401 invalid_token");
    expect(await errorCode(app.services.sessions.refresh(a.tokens.refreshToken))).toBe("401 invalid_token");
    expect(await errorCode(app.api.viewShared(link.token))).toBe("404 not_found");
    expect(await app.repos.users.get(a.userId)).toBeNull();
    expect(app.repos.records.dump().filter((r) => r.userId === a.userId)).toEqual([]);
    expect(app.repos.sessions.dumpTokens().filter((t) => t.userId === a.userId)).toEqual([]);

    // B is untouched.
    await app.api.viewShared(bSeed.link.token);
    expect(await app.services.vehicles.list(b.userId)).toHaveLength(1);

    // Logging in again with the same number starts a new, empty account.
    app.clock.advance(MINUTE);
    const again = await login(app, PHONE_A);
    expect(again.userId).not.toBe(a.userId);
    expect(await app.services.vehicles.list(again.userId)).toEqual([]);
  });

  it("export, account deletion, sign-out everywhere and unbinding need a step-up for exactly that action", async () => {
    // Required whatever STEP_UP_REQUIRED says: a stolen access token alone must not take the data or the car.
    const app = createTestApp({ STEP_UP_REQUIRED: "0" });
    const a = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    expect(await errorCode(app.api.exportData(auth))).toBe("403 step_up_required");
    expect(await errorCode(app.api.deleteAccount(auth, { confirm: "DELETE" }))).toBe("403 step_up_required");
    expect(await errorCode(app.api.logoutAll(auth))).toBe("403 step_up_required");
    expect(await errorCode(app.api.unbindDevice(auth, "OBDA0000000001"))).toBe("403 step_up_required");

    // A proof for one action does not do another.
    const forExport = await stepUpProof(app, auth, stepUpAccountPurpose("export"));
    expect(await errorCode(app.api.deleteAccount(auth, { confirm: "DELETE" }, forExport))).toBe(
      "403 step_up_invalid",
    );
    const forUnbind = await stepUpProof(app, auth, stepUpUnbindPurpose("OBDA0000000002"));
    expect(await errorCode(app.api.unbindDevice(auth, "OBDA0000000001", forUnbind))).toBe(
      "403 step_up_invalid",
    );
    // Single use.
    const exportProof = await stepUpProof(app, auth, stepUpAccountPurpose("export"));
    expect((await app.api.exportData(auth, exportProof)).user.id).toBe(a.userId);
    expect(await errorCode(app.api.exportData(auth, exportProof))).toBe("403 step_up_invalid");

    await app.api.logoutAll(auth, await stepUpProof(app, auth, stepUpAccountPurpose("logout_all")));
    expect(await errorCode(app.api.authenticate(`Bearer ${a.tokens.accessToken}`))).toBe("401 invalid_token");
  });

  it("a session signed in without a step-up key is told to sign in again", async () => {
    const app = createTestApp();
    const a = await login(app, PHONE_A);
    const auth = await app.api.authenticate(`Bearer ${a.tokens.accessToken}`);
    expect(await errorCode(app.api.stepUpChallenge(auth, { purpose: stepUpAccountPurpose("delete") }))).toBe(
      "409 step_up_not_enrolled",
    );
  });
});
