import type { StepUpAuthenticator } from "../src/remote/step-up";
import { describe, expect, it, vi } from "vitest";
import type { TelematicsApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { Alert, Device } from "../src/api/schemas";
import {
  buildAlertRows,
  formatAlert,
  formatVolts,
  normalizeSeverity,
  worstSeverity,
} from "../src/telematics/alerts";
import {
  CLAIM_CODE_ALPHABET,
  formatClaimCodeInput,
  normalizeClaimCode,
  normalizeDeviceId,
  parseClaimCode,
} from "../src/telematics/claim-code";
import {
  buildDeviceDetail,
  connectivityOf,
  summarizeDevice,
  vehicleLabel,
} from "../src/telematics/device-view";
import {
  type ClaimForm,
  claimErrorOf,
  createDevicesStore,
  loadErrorOf,
  validateClaimForm,
} from "../src/telematics/devices-store";
import { ageOf } from "../src/telematics/time";
import { DEVICE, NOW, TELEMETRY, VEHICLE, alert } from "./telematics-fixtures";

const PROMPT = { message: "confirm", cancelLabel: "cancel" };
const gateOk: StepUpAuthenticator = {
  availability: async () => "ready",
  authenticate: async () => ({ ok: true }),
};

describe("claim code", () => {
  it("normalizes like the backend (Crockford: O→0, I/L→1, no separators)", () => {
    expect(normalizeClaimCode("abcd-efgh-jkmn")).toBe("ABCDEFGHJKMN");
    expect(normalizeClaimCode(" o1il 2345 6789 ")).toBe("011123456789");
    expect(parseClaimCode("abcd-efgh-jkmn")).toBe("ABCDEFGHJKMN");
    expect(parseClaimCode("OOOO IIII LLLL")).toBe("000011111111");
  });

  it("rejects codes of the wrong length or with letters outside the alphabet", () => {
    expect(CLAIM_CODE_ALPHABET).toHaveLength(32);
    for (const bad of [
      "",
      "ABCD-EFGH-JKM",
      "ABCD-EFGH-JKMNP",
      "ABCD-EFGH-JKMU",
      "ABCD_EFGH_JKMN",
      "x".repeat(40),
    ]) {
      expect(parseClaimCode(bad), bad).toBeNull();
    }
  });

  it("formats input as the label shows it while typing", () => {
    expect(formatClaimCodeInput("")).toBe("");
    expect(formatClaimCodeInput("abc")).toBe("ABC");
    expect(formatClaimCodeInput("abcde")).toBe("ABCD-E");
    expect(formatClaimCodeInput("abcd-efgh-jkmn")).toBe("ABCD-EFGH-JKMN");
    expect(formatClaimCodeInput("abcdefghjkmnpqr")).toBe("ABCD-EFGH-JKMN");
    expect(formatClaimCodeInput("ab!u?cd")).toBe("ABCD");
    expect(formatClaimCodeInput("ABCD-")).toBe("ABCD");
  });

  it("checks device ids (command-protocol §6.2)", () => {
    expect(normalizeDeviceId(" OBDA0000000001 ")).toBe("OBDA0000000001");
    expect(normalizeDeviceId("dev_1-a")).toBe("dev_1-a");
    for (const bad of ["", "a|b", "a b", "x".repeat(65), "ид"])
      expect(normalizeDeviceId(bad), bad).toBeNull();
  });
});

const form = (over: Partial<ClaimForm> = {}): ClaimForm => ({
  deviceId: DEVICE.id,
  claimCode: "abcd-efgh-jkmn",
  vehicleId: VEHICLE.id,
  locationConsent: false,
  ...over,
});

describe("claim form", () => {
  it("validates before anything is sent; consent must be chosen explicitly", () => {
    expect(validateClaimForm(form())).toEqual({
      ok: true,
      input: {
        deviceId: DEVICE.id,
        claimCode: "ABCDEFGHJKMN",
        vehicleId: VEHICLE.id,
        locationConsent: false,
      },
    });
    expect(validateClaimForm(form({ deviceId: "a b" }))).toEqual({ ok: false, error: "invalid_device_id" });
    expect(validateClaimForm(form({ claimCode: "1234" }))).toEqual({
      ok: false,
      error: "invalid_claim_code",
    });
    expect(validateClaimForm(form({ vehicleId: null }))).toEqual({ ok: false, error: "no_vehicle" });
    expect(validateClaimForm(form({ locationConsent: null }))).toEqual({
      ok: false,
      error: "consent_required",
    });
  });

  it("maps the server's claim answers", () => {
    const e = (code: ConstructorParameters<typeof ApiError>[0], serverCode?: string) =>
      new ApiError(code, serverCode ? { serverCode } : {});
    expect(claimErrorOf(e("bad_request", "invalid_claim"))).toBe("invalid_claim");
    expect(claimErrorOf(e("conflict", "already_claimed"))).toBe("already_claimed");
    expect(claimErrorOf(e("conflict", "device_unavailable"))).toBe("device_unavailable");
    expect(claimErrorOf(e("conflict", "vehicle_has_device"))).toBe("vehicle_has_device");
    expect(claimErrorOf(e("conflict", "busy"))).toBe("failed");
    expect(claimErrorOf(e("not_found", "vehicle_not_found"))).toBe("vehicle_not_found");
    expect(claimErrorOf(e("not_found"))).toBe("failed");
    expect(claimErrorOf(e("rate_limited"))).toBe("rate_limited");
    expect(claimErrorOf(e("no_session"))).toBe("no_session");
    expect(claimErrorOf(e("unauthorized"))).toBe("no_session");
    expect(claimErrorOf(e("timeout"))).toBe("network");
    expect(claimErrorOf(new Error("x"))).toBe("failed");
    expect(loadErrorOf(e("not_configured"))).toBe("not_configured");
    expect(loadErrorOf(e("not_found"))).toBe("not_found");
    expect(loadErrorOf(e("invalid_response"))).toBe("failed");
  });
});

describe("alerts", () => {
  it("formats rows with i18n keys, severity color and details", () => {
    expect(formatAlert(alert())).toEqual({
      id: "a1",
      at: NOW - 60_000,
      severity: "warning",
      colorToken: "severityMedium",
      titleKey: "devices.alertType.battery_low",
      severityKey: "devices.severity.warning",
      details: [{ key: "devices.alertDetail.battery", params: { volts: "12.2" } }],
    });
    const dtc = formatAlert(alert({ type: "new_dtc", details: { codes: ["P0301", "P0171"] } }));
    expect(dtc.details).toEqual([{ key: "devices.alertDetail.codes", params: { codes: "P0301, P0171" } }]);
    const offline = formatAlert(alert({ type: "device_offline", details: { lastSeenAt: 5 } }));
    expect(offline.details).toEqual([{ key: "devices.alertDetail.lastSeen", params: { at: 5 } }]);
    const hot = formatAlert(
      alert({ type: "overheat", severity: "critical", details: { coolantC: 111.6, speedKmh: 0 } }),
    );
    expect(hot).toMatchObject({ colorToken: "severityCritical", severityKey: "devices.severity.critical" });
    expect(hot.details.map((d) => d.params)).toEqual([{ celsius: 112 }, { kmh: 0 }]);
  });

  it("handles types and severities a newer server may add", () => {
    const row = formatAlert(alert({ type: "geofence_exit", severity: "emergency" }));
    expect(row.titleKey).toBe("devices.alertType.unknown");
    expect(row.severity).toBe("warning");
    expect(normalizeSeverity("info")).toBe("info");
  });

  it("sorts newest first, then by severity", () => {
    const rows = buildAlertRows([
      alert({ id: "old", at: 1 }),
      alert({ id: "w", at: 5, severity: "warning" }),
      alert({ id: "c", at: 5, severity: "critical" }),
      alert({ id: "new", at: 9, severity: "info" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["new", "c", "w", "old"]);
    expect(worstSeverity([])).toBeNull();
    expect(worstSeverity([alert({ severity: "info" }), alert({ severity: "critical" })])).toBe("critical");
  });

  it("formats volts with one decimal", () => {
    expect(formatVolts(12_640)).toBe("12.6");
    expect(formatVolts(11_750)).toBe("11.8");
    expect(formatVolts(12_000)).toBe("12.0");
  });
});

describe("device view", () => {
  it("summarizes a device with its vehicle", () => {
    expect(summarizeDevice(DEVICE, [VEHICLE])).toMatchObject({
      id: DEVICE.id,
      statusKey: "devices.status.active",
      active: true,
      vehicleName: "Приус",
    });
    expect(summarizeDevice({ ...DEVICE, status: "frozen", vehicleId: null }, [VEHICLE])).toMatchObject({
      statusKey: "devices.status.unknown",
      active: false,
      vehicleName: null,
    });
    expect(vehicleLabel({ ...VEHICLE, name: " ", make: "Toyota", model: "Prius", year: 2012 })).toBe(
      "Toyota Prius 2012",
    );
    expect(vehicleLabel({ ...VEHICLE, name: null })).toBe(VEHICLE.vinMasked);
    expect(vehicleLabel(undefined)).toBeNull();
  });

  it("shows the last telemetry and position", () => {
    const view = buildDeviceDetail(DEVICE, TELEMETRY, [VEHICLE], NOW);
    expect(view).toMatchObject({
      connectivity: "recent",
      telemetry: {
        volts: "12.6",
        powerKey: "devices.power.STANDBY",
        ignition: false,
        speedKmh: 0,
        coolantC: null,
      },
      position: { e7: TELEMETRY.location, text: "47.918873, 106.917572", at: TELEMETRY.ts },
      positionMissing: null,
    });
  });

  it("says why no position is shown", () => {
    expect(
      buildDeviceDetail({ ...DEVICE, locationConsent: false }, { ...TELEMETRY, location: null }, [], NOW)
        .positionMissing,
    ).toBe("no_consent");
    expect(buildDeviceDetail(DEVICE, null, [], NOW)).toMatchObject({
      telemetry: null,
      positionMissing: "no_data",
    });
    expect(buildDeviceDetail(DEVICE, { ...TELEMETRY, location: null }, [], NOW).positionMissing).toBe(
      "no_fix",
    );
    expect(buildDeviceDetail(DEVICE, { ...TELEMETRY, powerState: "WARP" }, [], NOW).telemetry?.powerKey).toBe(
      "devices.power.unknown",
    );
  });

  it("tells sleeping devices from silent ones (backend offline windows)", () => {
    const sleeping = { ...TELEMETRY, powerState: "SLEEP" };
    expect(connectivityOf(null, null, NOW)).toBe("never");
    expect(connectivityOf(NOW - 14 * 60_000, null, NOW)).toBe("recent");
    expect(connectivityOf(NOW - 16 * 60_000, TELEMETRY, NOW)).toBe("quiet");
    expect(connectivityOf(NOW - 10 * 3_600_000, sleeping, NOW)).toBe("sleeping");
    expect(connectivityOf(NOW - 27 * 3_600_000, sleeping, NOW)).toBe("quiet");
  });

  it("formats ages", () => {
    expect(ageOf(NOW + 5000, NOW)).toEqual({ unit: "now", value: 0 });
    expect(ageOf(NOW - 59_000, NOW)).toEqual({ unit: "now", value: 0 });
    expect(ageOf(NOW - 5 * 60_000, NOW)).toEqual({ unit: "minutes", value: 5 });
    expect(ageOf(NOW - 3 * 3_600_000, NOW)).toEqual({ unit: "hours", value: 3 });
    expect(ageOf(NOW - 47 * 3_600_000, NOW)).toEqual({ unit: "hours", value: 47 });
    expect(ageOf(NOW - 72 * 3_600_000, NOW)).toEqual({ unit: "days", value: 3 });
  });
});

function fakeApi(over: Partial<TelematicsApi> = {}) {
  const device = (d: Device) => Promise.resolve(d);
  return {
    listVehicles: vi.fn<TelematicsApi["listVehicles"]>(
      over.listVehicles ?? (() => Promise.resolve([VEHICLE])),
    ),
    createVehicle: vi.fn<TelematicsApi["createVehicle"]>(
      over.createVehicle ?? ((input) => Promise.resolve({ ...VEHICLE, id: "v-new", name: input.name })),
    ),
    listDevices: vi.fn<TelematicsApi["listDevices"]>(over.listDevices ?? (() => Promise.resolve([DEVICE]))),
    getDevice: vi.fn<TelematicsApi["getDevice"]>(over.getDevice ?? (() => device(DEVICE))),
    claimDevice: vi.fn<TelematicsApi["claimDevice"]>(
      over.claimDevice ?? ((input) => device({ ...DEVICE, id: input.deviceId })),
    ),
    updateDevice: vi.fn<TelematicsApi["updateDevice"]>(
      over.updateDevice ?? ((_id, change) => device({ ...DEVICE, ...change })),
    ),
    unbindDevice: vi.fn<TelematicsApi["unbindDevice"]>(over.unbindDevice ?? (() => Promise.resolve())),
    latestTelemetry: vi.fn<TelematicsApi["latestTelemetry"]>(
      over.latestTelemetry ?? (() => Promise.resolve(TELEMETRY)),
    ),
    telemetryRange: vi.fn<TelematicsApi["telemetryRange"]>(
      over.telemetryRange ?? (() => Promise.resolve({ points: [TELEMETRY], nextCursor: null })),
    ),
    listAlerts: vi.fn<TelematicsApi["listAlerts"]>(
      over.listAlerts ?? (() => Promise.resolve<Alert[]>([alert()])),
    ),
  };
}

describe("devices store", () => {
  it("loads devices with the user's vehicles", async () => {
    const api = fakeApi();
    const store = createDevicesStore({ api, now: () => NOW });
    const pending = store.getState().loadList();
    expect(store.getState().list.status).toBe("loading");
    await pending;
    expect(store.getState().list).toEqual({
      status: "ready",
      devices: [DEVICE],
      vehicles: [VEHICLE],
      error: null,
    });
  });

  it("shows why the list could not be loaded", async () => {
    const store = createDevicesStore({
      api: fakeApi({ listDevices: () => Promise.reject(new ApiError("not_configured")) }),
    });
    await store.getState().loadList();
    expect(store.getState().list).toMatchObject({ status: "error", error: "not_configured" });
  });

  it("claims a device after validating the form", async () => {
    const api = fakeApi();
    const store = createDevicesStore({ api });
    expect(await store.getState().claimDevice(form({ locationConsent: null }))).toBe(false);
    expect(store.getState().claim).toEqual({ status: "error", error: "consent_required", claimedId: null });
    expect(api.claimDevice).not.toHaveBeenCalled();

    expect(await store.getState().claimDevice(form({ locationConsent: true }))).toBe(true);
    expect(api.claimDevice).toHaveBeenCalledWith({
      deviceId: DEVICE.id,
      claimCode: "ABCDEFGHJKMN",
      vehicleId: VEHICLE.id,
      locationConsent: true,
    });
    expect(store.getState().claim).toEqual({ status: "done", error: null, claimedId: DEVICE.id });
    expect(store.getState().list.devices.map((d) => d.id)).toEqual([DEVICE.id]);
    store.getState().resetClaim();
    expect(store.getState().claim.status).toBe("idle");
  });

  it("reports a refused claim", async () => {
    const store = createDevicesStore({
      api: fakeApi({
        claimDevice: () =>
          Promise.reject(new ApiError("bad_request", { status: 400, serverCode: "invalid_claim" })),
      }),
    });
    expect(await store.getState().claimDevice(form())).toBe(false);
    expect(store.getState().claim).toEqual({ status: "error", error: "invalid_claim", claimedId: null });
  });

  it("adds a vehicle by name only", async () => {
    const api = fakeApi();
    const store = createDevicesStore({ api });
    expect(await store.getState().createVehicle("   ")).toBeNull();
    expect(store.getState().action.error).toBe("invalid_name");
    expect(await store.getState().createVehicle(" Ланд ")).toBe("v-new");
    expect(api.createVehicle).toHaveBeenCalledWith({ name: "Ланд" });
    expect(store.getState().list.vehicles.map((v) => v.id)).toEqual(["v-new"]);
    expect(store.getState().action).toEqual({ busy: false, error: null });
  });

  it("loads the detail and survives missing telemetry or alerts", async () => {
    const store = createDevicesStore({
      api: fakeApi({ listAlerts: () => Promise.reject(new ApiError("server", { status: 500 })) }),
      now: () => NOW,
    });
    await store.getState().loadDetail(DEVICE.id);
    expect(store.getState().detail).toEqual({
      deviceId: DEVICE.id,
      status: "ready",
      device: DEVICE,
      latest: TELEMETRY,
      alerts: [],
      error: null,
      partial: true,
      loadedAt: NOW,
    });

    const missing = createDevicesStore({
      api: fakeApi({ getDevice: () => Promise.reject(new ApiError("not_found")) }),
    });
    await missing.getState().loadDetail("nope");
    expect(missing.getState().detail).toMatchObject({
      deviceId: "nope",
      status: "error",
      error: "not_found",
    });
  });

  it("drops the shown position when location consent is withdrawn", async () => {
    const api = fakeApi();
    const store = createDevicesStore({ api });
    await store.getState().loadDetail(DEVICE.id);
    expect(await store.getState().setLocationConsent(DEVICE.id, false)).toBe(true);
    expect(api.updateDevice).toHaveBeenCalledWith(DEVICE.id, { locationConsent: false });
    expect(store.getState().detail.device?.locationConsent).toBe(false);
    expect(store.getState().detail.latest?.location).toBeNull();
  });

  it("unbinds after the phone's gate and a server proof for device:unbind:<id>, then forgets the device", async () => {
    const api = fakeApi();
    const proof = vi.fn(async () => ({ ok: true as const, proof: "c.sig" }));
    const stepUp = { stepUp: gateOk, serverStepUp: { proof } };
    const store = createDevicesStore({ api, stepUp });
    await store.getState().loadList();
    await store.getState().loadDetail(DEVICE.id);
    expect(await store.getState().unbind(DEVICE.id, PROMPT)).toBe(true);
    expect(proof).toHaveBeenCalledWith(`device:unbind:${DEVICE.id}`);
    expect(api.unbindDevice).toHaveBeenCalledWith(DEVICE.id, { stepUpProof: "c.sig" });
    expect(store.getState().list.devices).toEqual([]);
    expect(store.getState().detail.deviceId).toBeNull();

    const failing = createDevicesStore({
      api: fakeApi({ unbindDevice: () => Promise.reject(new ApiError("network")) }),
      stepUp,
    });
    await failing.getState().loadList();
    expect(await failing.getState().unbind(DEVICE.id, PROMPT)).toBe(false);
    expect(failing.getState().action.error).toBe("network");
    expect(failing.getState().list.devices).toHaveLength(1);
  });

  it("does not unbind without the phone's gate or a step-up key", async () => {
    const api = fakeApi();
    const cancelled = createDevicesStore({
      api,
      stepUp: {
        stepUp: {
          availability: async () => "ready",
          authenticate: async () => ({ ok: false, reason: "cancelled" }),
        },
        serverStepUp: { proof: async () => ({ ok: true, proof: "c.sig" }) },
      },
    });
    expect(await cancelled.getState().unbind(DEVICE.id, PROMPT)).toBe(false);
    expect(cancelled.getState().action.error).toBe("step_up_cancelled");
    const noKey = createDevicesStore({
      api,
      stepUp: { stepUp: gateOk, serverStepUp: { proof: async () => ({ ok: false, error: "not_enrolled" }) } },
    });
    expect(await noKey.getState().unbind(DEVICE.id, PROMPT)).toBe(false);
    expect(noKey.getState().action.error).toBe("sign_in_again");
    const none = createDevicesStore({ api });
    expect(await none.getState().unbind(DEVICE.id, PROMPT)).toBe(false);
    expect(api.unbindDevice).not.toHaveBeenCalled();
  });

  it("clears everything on sign-out", async () => {
    const store = createDevicesStore({ api: fakeApi() });
    await store.getState().loadList();
    await store.getState().loadDetail(DEVICE.id);
    store.getState().clear();
    expect(store.getState().list.devices).toEqual([]);
    expect(store.getState().detail.device).toBeNull();
  });
});
