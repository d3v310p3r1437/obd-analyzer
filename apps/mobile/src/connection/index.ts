import { useStore } from "zustand";
import { ensureBlePermissions } from "../ble/permissions";
import { PlxLink, scanDevices, watchBluetoothState, type BluetoothState } from "../ble/plx-link";
import { createSimulatorTransport } from "../sim/ws-connector";
import { garageStore } from "../store/garage";
import { createConnectionStore, type ConnectionState } from "./connection-store";

/** Resolves with the first definite Bluetooth state (the manager may report "unknown" briefly). */
function currentBluetoothState(timeoutMs = 3000): Promise<BluetoothState> {
  return new Promise((resolve) => {
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      stop?.();
      resolve("unknown");
    }, timeoutMs);
    stop = watchBluetoothState((state) => {
      if (state === "unknown") return;
      clearTimeout(timer);
      stop?.();
      resolve(state);
    });
  });
}

export const connectionStore = createConnectionStore({
  ensurePermissions: ensureBlePermissions,
  bluetoothState: () => currentBluetoothState(),
  scan: scanDevices,
  createLink: () => new PlxLink(),
  createSocketTransport: createSimulatorTransport,
  garage: garageStore,
});

export function useConnection<T>(selector: (s: ConnectionState) => T): T {
  return useStore(connectionStore, selector);
}
