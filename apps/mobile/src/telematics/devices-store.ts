// State of the "Төхөөрөмж (T2)" screens: device list, claim, detail (status, last telemetry, alerts),
// location consent and unbind. Logic only; the screens subscribe.

import { stepUpUnbindPurpose } from "@obda/protocol";
import { type ActionStepUpDeps, type ActionStepUpError, actionStepUp } from "../auth/action-step-up";
import { createStore } from "zustand";
import type { TelematicsApi } from "../api/endpoints";
import { ApiError } from "../api/http";
import type { Alert, Device, RemoteVehicle, Telemetry } from "../api/schemas";
import { normalizeDeviceId, parseClaimCode } from "./claim-code";

/** Errors the list/detail screens show (i18n `devices.error.<code>`). */
export type LoadError = "not_configured" | "no_session" | "network" | "not_found" | "failed";

export type ClaimError =
  | "invalid_device_id"
  | "invalid_claim_code"
  | "no_vehicle"
  | "consent_required"
  // server answers (docs/specs/device-provisioning.md §3)
  | "invalid_claim"
  | "device_unavailable"
  | "already_claimed"
  | "vehicle_has_device"
  | "vehicle_not_found"
  | "rate_limited"
  | LoadError;

export type ActionError = "invalid_name" | "rate_limited" | ActionStepUpError | LoadError;

export type LoadStatus = "idle" | "loading" | "ready" | "error";

export interface ClaimForm {
  deviceId: string;
  claimCode: string;
  vehicleId: string | null;
  /** Explicit yes/no (SECURITY.md §6); null until the user chose. */
  locationConsent: boolean | null;
}

export const ALERTS_PAGE = 50;
export const MAX_VEHICLE_NAME = 80;

export interface DevicesState {
  list: { status: LoadStatus; devices: Device[]; vehicles: RemoteVehicle[]; error: LoadError | null };
  detail: {
    deviceId: string | null;
    status: LoadStatus;
    device: Device | null;
    latest: Telemetry | null;
    alerts: Alert[];
    error: LoadError | null;
    /** Telemetry or alerts could not be loaded; the device itself could. */
    partial: boolean;
    loadedAt: number | null;
  };
  claim: {
    status: "idle" | "submitting" | "done" | "error";
    error: ClaimError | null;
    claimedId: string | null;
  };
  action: { busy: boolean; error: ActionError | null };
  loadList(): Promise<void>;
  loadDetail(deviceId: string): Promise<void>;
  claimDevice(form: ClaimForm): Promise<boolean>;
  resetClaim(): void;
  /** Adds a vehicle on the server (name only, no VIN) for the claim; returns its id. */
  createVehicle(name: string): Promise<string | null>;
  setLocationConsent(deviceId: string, consent: boolean): Promise<boolean>;
  /** After the phone's gate and a server proof for `device:unbind:<deviceId>`. */
  unbind(deviceId: string, prompt: { message: string; cancelLabel: string }): Promise<boolean>;
  /** Forget everything (sign-out). */
  clear(): void;
}

export interface DevicesDeps {
  api: TelematicsApi;
  /** Step-up for unbinding (the server always asks for a proof). Absent: unbinding is refused here. */
  stepUp?: ActionStepUpDeps;
  now?(): number;
}

export function loadErrorOf(err: unknown): LoadError {
  if (!(err instanceof ApiError)) return "failed";
  switch (err.code) {
    case "not_configured":
    case "no_session":
    case "not_found":
      return err.code;
    case "unauthorized":
      return "no_session";
    case "network":
    case "timeout":
      return "network";
    default:
      return "failed";
  }
}

export function claimErrorOf(err: unknown): ClaimError {
  if (err instanceof ApiError) {
    const sc = err.serverCode;
    if (err.code === "bad_request" && sc === "invalid_claim") return "invalid_claim";
    if (
      err.code === "conflict" &&
      (sc === "device_unavailable" || sc === "already_claimed" || sc === "vehicle_has_device")
    ) {
      return sc;
    }
    if (err.code === "not_found" && sc === "vehicle_not_found") return "vehicle_not_found";
    if (err.code === "rate_limited") return "rate_limited";
    // An unknown device is the same 400 invalid_claim as a wrong code; a bare 404 is not expected here.
    if (err.code === "not_found") return "failed";
  }
  return loadErrorOf(err);
}

/** Checks the form before anything is sent. */
export function validateClaimForm(
  form: ClaimForm,
):
  | { ok: true; input: { deviceId: string; claimCode: string; vehicleId: string; locationConsent: boolean } }
  | { ok: false; error: ClaimError } {
  const deviceId = normalizeDeviceId(form.deviceId);
  if (deviceId === null) return { ok: false, error: "invalid_device_id" };
  const claimCode = parseClaimCode(form.claimCode);
  if (claimCode === null) return { ok: false, error: "invalid_claim_code" };
  if (form.vehicleId === null) return { ok: false, error: "no_vehicle" };
  if (form.locationConsent === null) return { ok: false, error: "consent_required" };
  return {
    ok: true,
    input: { deviceId, claimCode, vehicleId: form.vehicleId, locationConsent: form.locationConsent },
  };
}

const emptyDetail: DevicesState["detail"] = {
  deviceId: null,
  status: "idle",
  device: null,
  latest: null,
  alerts: [],
  error: null,
  partial: false,
  loadedAt: null,
};

export function createDevicesStore(deps: DevicesDeps) {
  const now = deps.now ?? Date.now;
  let listController: AbortController | null = null;
  let detailController: AbortController | null = null;

  return createStore<DevicesState>()((set, get) => {
    const replaceDevice = (d: Device) =>
      set((s) => ({
        list: {
          ...s.list,
          devices: s.list.devices.some((x) => x.id === d.id)
            ? s.list.devices.map((x) => (x.id === d.id ? d : x))
            : [...s.list.devices, d],
        },
        detail: s.detail.deviceId === d.id ? { ...s.detail, device: d } : s.detail,
      }));

    const act = async <T>(
      run: () => Promise<T>,
      mapError: (err: unknown) => ActionError = loadErrorOf,
    ): Promise<T | null> => {
      set({ action: { busy: true, error: null } });
      try {
        const result = await run();
        set({ action: { busy: false, error: null } });
        return result;
      } catch (err) {
        set({ action: { busy: false, error: mapError(err) } });
        return null;
      }
    };

    return {
      list: { status: "idle", devices: [], vehicles: [], error: null },
      detail: emptyDetail,
      claim: { status: "idle", error: null, claimedId: null },
      action: { busy: false, error: null },

      async loadList() {
        listController?.abort();
        const ac = new AbortController();
        listController = ac;
        set((s) => ({ list: { ...s.list, status: "loading", error: null } }));
        try {
          const [devices, vehicles] = await Promise.all([
            deps.api.listDevices({ signal: ac.signal }),
            deps.api.listVehicles({ signal: ac.signal }),
          ]);
          if (listController !== ac) return;
          set({ list: { status: "ready", devices, vehicles, error: null } });
        } catch (err) {
          if (listController !== ac) return;
          set((s) => ({ list: { ...s.list, status: "error", error: loadErrorOf(err) } }));
        } finally {
          if (listController === ac) listController = null;
        }
      },

      async loadDetail(deviceId) {
        detailController?.abort();
        const ac = new AbortController();
        detailController = ac;
        set((s) => ({
          detail:
            s.detail.deviceId === deviceId
              ? { ...s.detail, status: "loading", error: null }
              : { ...emptyDetail, deviceId, status: "loading" },
        }));
        const o = { signal: ac.signal };
        const [device, latest, alerts] = await Promise.allSettled([
          deps.api.getDevice(deviceId, o),
          deps.api.latestTelemetry(deviceId, o),
          deps.api.listAlerts(deviceId, ALERTS_PAGE, o),
        ]);
        if (detailController !== ac) return;
        detailController = null;
        if (device.status === "rejected") {
          set((s) => ({ detail: { ...s.detail, status: "error", error: loadErrorOf(device.reason) } }));
          return;
        }
        set({
          detail: {
            deviceId,
            status: "ready",
            device: device.value,
            latest: latest.status === "fulfilled" ? latest.value : null,
            alerts: alerts.status === "fulfilled" ? alerts.value : [],
            error: null,
            partial: latest.status === "rejected" || alerts.status === "rejected",
            loadedAt: now(),
          },
        });
        replaceDevice(device.value);
      },

      async claimDevice(form) {
        if (get().claim.status === "submitting") return false;
        const checked = validateClaimForm(form);
        if (!checked.ok) {
          set({ claim: { status: "error", error: checked.error, claimedId: null } });
          return false;
        }
        set({ claim: { status: "submitting", error: null, claimedId: null } });
        try {
          const device = await deps.api.claimDevice(checked.input);
          replaceDevice(device);
          set({ claim: { status: "done", error: null, claimedId: device.id } });
          return true;
        } catch (err) {
          set({ claim: { status: "error", error: claimErrorOf(err), claimedId: null } });
          return false;
        }
      },

      resetClaim() {
        set({ claim: { status: "idle", error: null, claimedId: null } });
      },

      async createVehicle(name) {
        const trimmed = name.trim();
        if (trimmed.length === 0 || trimmed.length > MAX_VEHICLE_NAME) {
          set({ action: { busy: false, error: "invalid_name" } });
          return null;
        }
        const vehicle = await act(
          () => deps.api.createVehicle({ name: trimmed }),
          (err) =>
            err instanceof ApiError && err.code === "rate_limited" ? "rate_limited" : loadErrorOf(err),
        );
        if (!vehicle) return null;
        set((s) => ({ list: { ...s.list, vehicles: [...s.list.vehicles, vehicle] } }));
        return vehicle.id;
      },

      async setLocationConsent(deviceId, consent) {
        const device = await act(() => deps.api.updateDevice(deviceId, { locationConsent: consent }));
        if (!device) return false;
        replaceDevice(device);
        // Withdrawing consent deletes stored positions on the server: drop the one shown here too.
        if (!consent) {
          set((s) => ({
            detail:
              s.detail.deviceId === deviceId && s.detail.latest
                ? { ...s.detail, latest: { ...s.detail.latest, location: null } }
                : s.detail,
          }));
        }
        return true;
      },

      async unbind(deviceId, prompt) {
        if (!deps.stepUp) {
          set({ action: { busy: false, error: "step_up" } });
          return false;
        }
        const gate = await actionStepUp(deps.stepUp, stepUpUnbindPurpose(deviceId), prompt);
        if (!gate.ok) {
          set({ action: { busy: false, error: gate.error } });
          return false;
        }
        const done = await act(async () => {
          await deps.api.unbindDevice(deviceId, { stepUpProof: gate.proof });
          return true;
        });
        if (!done) return false;
        set((s) => ({
          list: { ...s.list, devices: s.list.devices.filter((d) => d.id !== deviceId) },
          detail: s.detail.deviceId === deviceId ? emptyDetail : s.detail,
        }));
        return true;
      },

      clear() {
        listController?.abort();
        detailController?.abort();
        listController = null;
        detailController = null;
        set({
          list: { status: "idle", devices: [], vehicles: [], error: null },
          detail: emptyDetail,
          claim: { status: "idle", error: null, claimedId: null },
          action: { busy: false, error: null },
        });
      },
    };
  });
}
