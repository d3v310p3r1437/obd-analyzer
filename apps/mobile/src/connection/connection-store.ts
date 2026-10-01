// Adapter connection flow (logic only; screens subscribe to this store).
// Native pieces (permissions, BLE manager) are injected so the flow is unit-testable.

import {
  BleTransport,
  DEFAULT_RETRY,
  ElmDriver,
  ElmError,
  WriteGate,
  connectWithRetry,
  describeEcu,
  isLikelyObdAdapter,
  readMode09,
  type AdapterInfo,
  type BleDeviceInfo,
  type BleLink,
  type EcuDescription,
  type ProtocolInfo,
  type RetryPolicy,
  type Transport,
  type VinResult,
} from "@obda/core";
import { createStore, type StoreApi } from "zustand";
import type { PermissionOutcome } from "../ble/permissions-logic";
import type { GarageState } from "../store/garage";

export type BluetoothState = "on" | "off" | "unauthorized" | "unsupported" | "unknown";

export interface ConnectionDeps {
  ensurePermissions(): Promise<PermissionOutcome>;
  bluetoothState(): Promise<BluetoothState>;
  scan(onDevice: (d: BleDeviceInfo) => void, onError: (e: Error) => void): () => void;
  createLink(): BleLink;
  /** Network transport to the obdsim emulator (WebSocket in the app, see sim/ws-connector). */
  createSocketTransport?(host: string, port: number): Transport;
  garage: StoreApi<GarageState>;
  retry?: RetryPolicy;
}

export type ConnectionPhase = "idle" | "scanning" | "connecting" | "identifying" | "connected" | "error";

export type ConnectionError =
  | "permission_denied"
  | "permission_blocked"
  | "bluetooth_off"
  | "bluetooth_unsupported"
  | "scan_failed"
  | "connect_failed"
  | "not_elm"
  | "unknown";

/** Non-fatal: the adapter is connected but the vehicle was not (or must not be) queried. */
export type ConnectionWarning = "ignition_not_confirmed" | "no_vehicle_response";

export interface ConnectionState {
  phase: ConnectionPhase;
  error: ConnectionError | null;
  errorDetail: string | null;
  warning: ConnectionWarning | null;
  devices: BleDeviceInfo[];
  deviceId: string | null;
  adapter: AdapterInfo | null;
  protocol: (ProtocolInfo & { auto: boolean }) | null;
  ecus: EcuDescription[];
  vin: VinResult | null;
  vehicleId: string | null;
  /** Live driver for diagnostics screens (P1-14+). */
  driver: ElmDriver | null;
  /** Closed by default; only DiagnosticSession.clearDtcs opens it for one request. */
  writeGate: WriteGate | null;
  /**
   * "simulator" only after the obdsim handshake (AT#OBDSIM) succeeds; any other network
   * connection is "network" and treated as a real vehicle (it could bridge to a real adapter).
   */
  transportKind: "ble" | "network" | "simulator" | null;
  startScan(): Promise<void>;
  stopScan(): void;
  /**
   * `ignitionOn`: the user confirmed the ignition is on. Without it no OBD request is sent, so
   * sleeping ECUs are not woken up (CLAUDE.md hard rule 4).
   */
  connect(deviceId: string, opts: { ignitionOn: boolean }): Promise<void>;
  /** Development/demo: connect to the obdsim ELM327 emulator over the network (P1-18). */
  connectSimulator(opts: { host: string; port: number; ignitionOn: boolean }): Promise<void>;
  disconnect(): Promise<void>;
}

const IDLE = {
  phase: "idle" as const,
  error: null,
  errorDetail: null,
  warning: null,
  deviceId: null,
  adapter: null,
  protocol: null,
  ecus: [],
  vin: null,
  vehicleId: null,
  driver: null,
  writeGate: null,
  transportKind: null,
};

function sortDevices(devices: BleDeviceInfo[]): BleDeviceInfo[] {
  return [...devices].sort((a, b) => {
    const likely = Number(isLikelyObdAdapter(b)) - Number(isLikelyObdAdapter(a));
    return likely !== 0 ? likely : (b.rssi ?? -999) - (a.rssi ?? -999);
  });
}

export function createConnectionStore(deps: ConnectionDeps) {
  let stopScanner: (() => void) | null = null;
  let transport: Transport | null = null;

  return createStore<ConnectionState>()((set, get) => {
    const fail = (error: ConnectionError, detail?: string) =>
      set({ phase: "error", error, errorDetail: detail ?? null });

    const stopScan = () => {
      stopScanner?.();
      stopScanner = null;
    };

    const closeTransport = async () => {
      const t = transport;
      transport = null;
      await t?.close().catch(() => undefined);
    };

    /** Shared flow once a transport is open: ELM init -> (handshake) -> identify -> garage. */
    const setup = async (t: Transport, kind: "ble" | "network", ignitionOn: boolean) => {
      const writeGate = new WriteGate();
      const driver = new ElmDriver(t, { writeGate });
      try {
        const info = await driver.initialize({ probeVehicle: ignitionOn, protocolFallback: [5, 4, 3] });
        const transportKind = kind === "network" && (await driver.isSimulator()) ? "simulator" : kind;
        set({ adapter: info.adapter, protocol: info.protocol, driver, writeGate, transportKind });
        if (!ignitionOn) {
          set({ phase: "connected", warning: "ignition_not_confirmed" });
          return;
        }
        if (!info.vehicleResponded) {
          set({ phase: "connected", warning: "no_vehicle_response" });
          return;
        }
        set({ phase: "identifying" });
        const ecuIds = [...new Set((await driver.request("0100")).map((r) => r.ecu))];
        const ecus = ecuIds.map(describeEcu).sort((a, b) => a.ecu.localeCompare(b.ecu));
        const vinResults = readMode09(await driver.request("0902"), "vin", {
          can: info.protocol?.can ?? true,
        });
        const found = vinResults.find(
          (r): r is { ecu: string; value: VinResult } => "value" in r && r.value.vin !== null,
        );
        const vin = found?.value ?? null;

        const garage = deps.garage.getState();
        const existing = vin?.vin ? garage.vehicles.find((v) => v.vin === vin.vin?.toUpperCase()) : undefined;
        const vehicleId = existing?.id ?? garage.addVehicle({ vin: vin?.vin ?? null, name: null });
        deps.garage.getState().select(vehicleId);
        set({ phase: "connected", ecus, vin, vehicleId });
      } catch (e) {
        await closeTransport();
        set({ driver: null, writeGate: null, transportKind: null });
        if (e instanceof ElmError && e.code === "NOT_ELM") return fail("not_elm", e.message);
        return fail("unknown", (e as Error).message);
      }
    };

    return {
      ...IDLE,
      devices: [],

      async startScan() {
        stopScan();
        set({ ...IDLE, devices: [] });
        const permission = await deps.ensurePermissions();
        if (permission !== "granted") {
          fail(permission === "blocked" ? "permission_blocked" : "permission_denied");
          return;
        }
        const bt = await deps.bluetoothState();
        if (bt === "off") return fail("bluetooth_off");
        if (bt === "unauthorized") return fail("permission_denied");
        if (bt === "unsupported") return fail("bluetooth_unsupported");
        set({ phase: "scanning" });
        stopScanner = deps.scan(
          (device) =>
            set((s) => ({ devices: sortDevices([...s.devices.filter((d) => d.id !== device.id), device]) })),
          (e) => {
            stopScan();
            fail("scan_failed", e.message);
          },
        );
      },

      stopScan() {
        stopScan();
        if (get().phase === "scanning") set({ phase: "idle" });
      },

      async connect(deviceId, { ignitionOn }) {
        stopScan();
        await closeTransport();
        set({ ...IDLE, devices: get().devices, phase: "connecting", deviceId });
        const link = deps.createLink();
        try {
          transport = await connectWithRetry(
            () => new BleTransport(link, deviceId),
            deps.retry ?? DEFAULT_RETRY,
          );
        } catch (e) {
          return fail("connect_failed", (e as Error).message);
        }
        await setup(transport, "ble", ignitionOn);
      },

      async connectSimulator({ host, port, ignitionOn }) {
        stopScan();
        await closeTransport();
        set({ ...IDLE, devices: get().devices, phase: "connecting", deviceId: `${host}:${port}` });
        if (!deps.createSocketTransport) return fail("connect_failed", "network transport is not available");
        const t = deps.createSocketTransport(host, port);
        try {
          await t.open({ timeoutMs: 5000 });
        } catch (e) {
          return fail("connect_failed", (e as Error).message);
        }
        transport = t;
        await setup(t, "network", ignitionOn);
      },

      async disconnect() {
        stopScan();
        await closeTransport();
        set({ ...IDLE, devices: get().devices });
      },
    };
  });
}
