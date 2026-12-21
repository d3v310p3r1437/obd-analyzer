// Minimal Web Bluetooth typings (the API is not in TypeScript's DOM lib) and feature detection.
// Web Bluetooth exists in Chromium browsers (Chrome/Edge on Android, Windows, macOS, Linux, ChromeOS)
// on https pages; Safari (all iOS browsers) and Firefox do not implement it.

export interface WebBtCharacteristicProperties {
  write: boolean;
  writeWithoutResponse: boolean;
  notify: boolean;
  indicate: boolean;
}

export interface WebBtCharacteristic extends EventTarget {
  uuid: string;
  service: { uuid: string };
  properties: WebBtCharacteristicProperties;
  value?: DataView;
  writeValueWithResponse(data: BufferSource): Promise<void>;
  writeValueWithoutResponse(data: BufferSource): Promise<void>;
  startNotifications(): Promise<WebBtCharacteristic>;
  stopNotifications(): Promise<WebBtCharacteristic>;
}

export interface WebBtService {
  uuid: string;
  getCharacteristics(): Promise<WebBtCharacteristic[]>;
}

export interface WebBtServer {
  connected: boolean;
  connect(): Promise<WebBtServer>;
  disconnect(): void;
  getPrimaryServices(): Promise<WebBtService[]>;
}

export interface WebBtDevice extends EventTarget {
  id: string;
  name?: string;
  gatt?: WebBtServer;
}

export interface WebBluetooth {
  getAvailability?(): Promise<boolean>;
  requestDevice(options: { acceptAllDevices: true; optionalServices: string[] }): Promise<WebBtDevice>;
}

export function webBluetooth(): WebBluetooth | null {
  const nav = (globalThis as { navigator?: { bluetooth?: WebBluetooth } }).navigator;
  return nav?.bluetooth ?? null;
}

export function isWebBluetoothSupported(): boolean {
  return webBluetooth() !== null;
}
