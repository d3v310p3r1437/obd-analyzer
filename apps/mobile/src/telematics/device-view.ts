// What the device list and the device detail screen show, computed from API data (pure).

import type { Device, RemoteVehicle, Telemetry } from "../api/schemas";
import { type Degrees, type PositionE7, formatCoordinates, toDegrees } from "../map/links";
import { formatVolts } from "./alerts";

export const KNOWN_DEVICE_STATUSES = ["active", "suspended", "retired"] as const;
export const KNOWN_POWER_STATES = ["DRIVING", "STANDBY", "SLEEP", "LOW_BATT", "CUTOFF"] as const;

/** Same windows as the backend's `device_offline` rule (P3-06): 15 min awake, 26 h asleep. */
export const AWAKE_QUIET_MS = 15 * 60_000;
export const ASLEEP_QUIET_MS = 26 * 3_600_000;

/**
 * recent: heard from within 15 minutes. sleeping: asleep or saving the battery, as it said last, and
 * still within 26 hours. quiet: longer silent than expected. never: no message since it was claimed.
 */
export type Connectivity = "recent" | "sleeping" | "quiet" | "never";

export interface TelemetryView {
  at: number;
  volts: string;
  /** i18n key `devices.power.<STATE>` or `devices.power.unknown`. */
  powerKey: string;
  ignition: boolean;
  speedKmh: number | null;
  coolantC: number | null;
}

export interface DeviceSummary {
  id: string;
  /** i18n key `devices.status.<status>` or `devices.status.unknown`. */
  statusKey: string;
  active: boolean;
  vehicleName: string | null;
  vehicleId: string | null;
  firmwareVersion: string;
  hardwareRev: string;
  locationConsent: boolean;
  lastSeenAt: number | null;
}

export interface DeviceDetailView extends DeviceSummary {
  connectivity: Connectivity;
  telemetry: TelemetryView | null;
  position: { e7: PositionE7; degrees: Degrees; text: string; at: number } | null;
  /** Why no position is shown. */
  positionMissing: "no_consent" | "no_fix" | "no_data" | null;
}

function known<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

export function vehicleLabel(v: RemoteVehicle | undefined): string | null {
  if (!v) return null;
  const name = v.name?.trim();
  if (name) return name;
  const parts = [v.make, v.model, v.year !== null ? String(v.year) : null].filter((p): p is string => !!p);
  if (parts.length > 0) return parts.join(" ");
  return v.vinMasked;
}

export function summarizeDevice(device: Device, vehicles: readonly RemoteVehicle[]): DeviceSummary {
  return {
    id: device.id,
    statusKey: `devices.status.${known(KNOWN_DEVICE_STATUSES, device.status) ? device.status : "unknown"}`,
    active: device.status === "active",
    vehicleId: device.vehicleId,
    vehicleName: vehicleLabel(vehicles.find((v) => v.id === device.vehicleId)),
    firmwareVersion: device.firmwareVersion,
    hardwareRev: device.hardwareRev,
    locationConsent: device.locationConsent,
    lastSeenAt: device.lastSeenAt,
  };
}

export function connectivityOf(
  lastSeenAt: number | null,
  latest: Telemetry | null,
  now: number,
): Connectivity {
  if (lastSeenAt === null) return "never";
  const silent = now - lastSeenAt;
  if (silent <= AWAKE_QUIET_MS) return "recent";
  const asleep = latest !== null && ["SLEEP", "LOW_BATT", "CUTOFF"].includes(latest.powerState);
  if (asleep && silent <= ASLEEP_QUIET_MS) return "sleeping";
  return "quiet";
}

export function buildDeviceDetail(
  device: Device,
  latest: Telemetry | null,
  vehicles: readonly RemoteVehicle[],
  now: number,
): DeviceDetailView {
  const telemetry: TelemetryView | null = latest && {
    at: latest.ts,
    volts: formatVolts(latest.batteryMv),
    powerKey: `devices.power.${known(KNOWN_POWER_STATES, latest.powerState) ? latest.powerState : "unknown"}`,
    ignition: latest.ignition,
    speedKmh: latest.speedKmh,
    coolantC: latest.coolantC,
  };
  const location = latest?.location ?? null;
  const degrees = location ? toDegrees(location) : null;
  const position =
    latest && location && degrees
      ? {
          e7: { latE7: location.latE7, lonE7: location.lonE7 },
          degrees,
          text: formatCoordinates(degrees),
          at: latest.ts,
        }
      : null;
  const positionMissing = position
    ? null
    : !device.locationConsent
      ? "no_consent"
      : latest === null
        ? "no_data"
        : "no_fix";
  return {
    ...summarizeDevice(device, vehicles),
    connectivity: connectivityOf(device.lastSeenAt, latest, now),
    telemetry,
    position,
    positionMissing,
  };
}
