// Boundary between @obda/core and a native BLE library (react-native-ble-plx in the app).
// Everything above this interface is plain TypeScript and unit-testable without a phone.

export interface BleDeviceInfo {
  id: string;
  name: string | null;
  /** Advertised service UUIDs (16-bit or 128-bit, any case). */
  serviceUuids: string[];
  rssi?: number | null;
}

export interface BleCharacteristicInfo {
  serviceUuid: string;
  uuid: string;
  writeWithResponse: boolean;
  writeWithoutResponse: boolean;
  notify: boolean;
  indicate: boolean;
}

export interface BleLink {
  connect(deviceId: string, opts: { timeoutMs: number }): Promise<void>;
  /** Discovers services/characteristics of a connected device. */
  discover(deviceId: string): Promise<BleCharacteristicInfo[]>;
  /** Android only; returns the granted MTU. Omit on platforms that negotiate automatically. */
  requestMtu?(deviceId: string, mtu: number): Promise<number>;
  write(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: boolean,
  ): Promise<void>;
  /** Starts notifications/indications; returns an unsubscribe function. */
  subscribe(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    onData: (data: Uint8Array) => void,
    onError: (error: Error) => void,
  ): () => void;
  /** Called on an unexpected disconnect; returns an unsubscribe function. */
  onDisconnected(deviceId: string, callback: () => void): () => void;
  disconnect(deviceId: string): Promise<void>;
}
