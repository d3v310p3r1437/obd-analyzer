import type { HttpResponse } from "../src/api/http";
import type { Alert, Device, RemoteVehicle, Telemetry } from "../src/api/schemas";

export const AT = `at_${"A".repeat(43)}`;
export const RT = `rt_${"R".repeat(43)}`;
export const AT2 = `at_${"C".repeat(43)}`;
export const RT2 = `rt_${"S".repeat(43)}`;

export const NOW = 1_800_000_000_000;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json: () => Promise.resolve(body),
  };
}

export const VEHICLE: RemoteVehicle = {
  id: "11111111-1111-4111-8111-111111111111",
  version: 1,
  name: "Приус",
  vinMasked: "*******456789",
  make: null,
  model: null,
  year: null,
};

export const DEVICE: Device = {
  id: "OBDA0000000001",
  hardwareRev: "A",
  firmwareVersion: "0.3.0",
  status: "active",
  vehicleId: VEHICLE.id,
  locationConsent: true,
  claimedAt: NOW - 86_400_000,
  lastSeenAt: NOW - 5 * 60_000,
  certificateExpiresAt: null,
};

export const TELEMETRY: Telemetry = {
  ts: NOW - 5 * 60_000,
  receivedAt: NOW - 5 * 60_000 + 500,
  powerState: "STANDBY",
  batteryMv: 12_640,
  ignition: false,
  location: { latE7: 479_188_730, lonE7: 1_069_175_720 },
  speedKmh: 0,
  dtcs: null,
  motion: false,
  coolantC: null,
};

export function alert(over: Partial<Alert> = {}): Alert {
  return {
    id: "a1",
    type: "battery_low",
    severity: "warning",
    at: NOW - 60_000,
    createdAt: NOW - 59_000,
    details: { batteryMv: 12_150 },
    ...over,
  };
}
