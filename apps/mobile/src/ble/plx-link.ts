import {
  base64Decode,
  base64Encode,
  type BleCharacteristicInfo,
  type BleDeviceInfo,
  type BleLink,
} from "@obda/core";
import { BleManager, State, type Device } from "react-native-ble-plx";

/** One BleManager per app (the library requires a single instance). */
let manager: BleManager | null = null;
export function getBleManager(): BleManager {
  manager ??= new BleManager();
  return manager;
}

function toDeviceInfo(d: Device): BleDeviceInfo {
  return { id: d.id, name: d.name ?? d.localName ?? null, serviceUuids: d.serviceUUIDs ?? [], rssi: d.rssi };
}

/** react-native-ble-plx implementation of the core BleLink boundary. */
export class PlxLink implements BleLink {
  constructor(private readonly ble: BleManager = getBleManager()) {}

  async connect(deviceId: string, opts: { timeoutMs: number }): Promise<void> {
    await this.ble.connectToDevice(deviceId, { timeout: opts.timeoutMs });
  }

  async discover(deviceId: string): Promise<BleCharacteristicInfo[]> {
    await this.ble.discoverAllServicesAndCharacteristicsForDevice(deviceId);
    const out: BleCharacteristicInfo[] = [];
    for (const service of await this.ble.servicesForDevice(deviceId)) {
      for (const c of await this.ble.characteristicsForDevice(deviceId, service.uuid)) {
        out.push({
          serviceUuid: c.serviceUUID,
          uuid: c.uuid,
          writeWithResponse: c.isWritableWithResponse,
          writeWithoutResponse: c.isWritableWithoutResponse,
          notify: c.isNotifiable,
          indicate: c.isIndicatable,
        });
      }
    }
    return out;
  }

  async requestMtu(deviceId: string, mtu: number): Promise<number> {
    const device = await this.ble.requestMTUForDevice(deviceId, mtu);
    return device.mtu;
  }

  async write(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: boolean,
  ): Promise<void> {
    const value = base64Encode(data);
    if (withResponse)
      await this.ble.writeCharacteristicWithResponseForDevice(deviceId, serviceUuid, charUuid, value);
    else await this.ble.writeCharacteristicWithoutResponseForDevice(deviceId, serviceUuid, charUuid, value);
  }

  subscribe(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    onData: (data: Uint8Array) => void,
    onError: (error: Error) => void,
  ): () => void {
    const sub = this.ble.monitorCharacteristicForDevice(
      deviceId,
      serviceUuid,
      charUuid,
      (error, characteristic) => {
        if (error) onError(error);
        else if (characteristic?.value) onData(base64Decode(characteristic.value));
      },
    );
    return () => sub.remove();
  }

  onDisconnected(deviceId: string, callback: () => void): () => void {
    const sub = this.ble.onDeviceDisconnected(deviceId, () => callback());
    return () => sub.remove();
  }

  async disconnect(deviceId: string): Promise<void> {
    await this.ble.cancelDeviceConnection(deviceId);
  }
}

export type BluetoothState = "on" | "off" | "unauthorized" | "unsupported" | "unknown";

function mapState(s: State): BluetoothState {
  switch (s) {
    case State.PoweredOn:
      return "on";
    case State.PoweredOff:
      return "off";
    case State.Unauthorized:
      return "unauthorized";
    case State.Unsupported:
      return "unsupported";
    default:
      return "unknown";
  }
}

/** Subscribes to adapter (phone Bluetooth) state; emits the current state immediately. */
export function watchBluetoothState(onChange: (state: BluetoothState) => void): () => void {
  const sub = getBleManager().onStateChange((s) => onChange(mapState(s)), true);
  return () => sub.remove();
}

/** Scans for BLE devices until stopped; duplicates are filtered by id. Returns a stop function. */
export function scanDevices(
  onDevice: (device: BleDeviceInfo) => void,
  onError: (e: Error) => void,
): () => void {
  const ble = getBleManager();
  const seen = new Set<string>();
  void ble.startDeviceScan(null, null, (error, device) => {
    if (error) {
      onError(error);
      return;
    }
    if (device && !seen.has(device.id)) {
      seen.add(device.id);
      onDevice(toDeviceInfo(device));
    }
  });
  return () => {
    void ble.stopDeviceScan();
  };
}
