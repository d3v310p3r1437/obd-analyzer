// Web build of ./plx-link.ts: the core BleLink boundary on Web Bluetooth (Chromium browsers only; see
// ./web-bluetooth.ts). Differences from the phone:
//  - there is no background scan: the browser shows its own device chooser, and the chosen adapter is
//    the only "scan result";
//  - only GATT services listed up front are reachable, so the known OBD adapter services are requested.
import {
  KNOWN_ADAPTER_PROFILES,
  expandUuid,
  type BleCharacteristicInfo,
  type BleDeviceInfo,
  type BleLink,
} from "@obda/core";
import { webBluetooth, type WebBtCharacteristic, type WebBtDevice } from "./web-bluetooth";

/** Services the browser may expose after the user picks an adapter (known OBD adapter layouts). */
export const OBD_ADAPTER_SERVICES: string[] = [
  ...new Set([...KNOWN_ADAPTER_PROFILES.map((p) => expandUuid(p.service)), expandUuid("18f0")]),
];

/** Devices the user picked in the browser's chooser during this page's life. */
const picked = new Map<string, WebBtDevice>();

function device(deviceId: string): WebBtDevice {
  const d = picked.get(deviceId);
  if (!d) throw new Error("adapter not chosen in this browser session");
  return d;
}

export class PlxLink implements BleLink {
  private readonly chars = new Map<string, WebBtCharacteristic>();

  private char(deviceId: string, serviceUuid: string, charUuid: string): WebBtCharacteristic {
    const c = this.chars.get(`${deviceId}|${expandUuid(serviceUuid)}|${expandUuid(charUuid)}`);
    if (!c) throw new Error(`characteristic ${charUuid} not discovered`);
    return c;
  }

  async connect(deviceId: string, opts: { timeoutMs: number }): Promise<void> {
    const gatt = device(deviceId).gatt;
    if (!gatt) throw new Error("adapter has no GATT server");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`connect timed out after ${opts.timeoutMs} ms`)),
        opts.timeoutMs,
      );
    });
    try {
      await Promise.race([gatt.connect(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async discover(deviceId: string): Promise<BleCharacteristicInfo[]> {
    const gatt = device(deviceId).gatt;
    if (!gatt) return [];
    const out: BleCharacteristicInfo[] = [];
    for (const service of await gatt.getPrimaryServices()) {
      for (const c of await service.getCharacteristics()) {
        this.chars.set(`${deviceId}|${expandUuid(service.uuid)}|${expandUuid(c.uuid)}`, c);
        out.push({
          serviceUuid: service.uuid,
          uuid: c.uuid,
          writeWithResponse: c.properties.write,
          writeWithoutResponse: c.properties.writeWithoutResponse,
          notify: c.properties.notify,
          indicate: c.properties.indicate,
        });
      }
    }
    return out;
  }

  async write(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: boolean,
  ): Promise<void> {
    const c = this.char(deviceId, serviceUuid, charUuid);
    const copy = new Uint8Array(data);
    if (withResponse) await c.writeValueWithResponse(copy);
    else await c.writeValueWithoutResponse(copy);
  }

  subscribe(
    deviceId: string,
    serviceUuid: string,
    charUuid: string,
    onData: (data: Uint8Array) => void,
    onError: (error: Error) => void,
  ): () => void {
    const c = this.char(deviceId, serviceUuid, charUuid);
    const listener = (event: Event) => {
      const v = (event.target as WebBtCharacteristic).value;
      if (v) onData(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
    };
    c.addEventListener("characteristicvaluechanged", listener);
    c.startNotifications().catch((e: unknown) => onError(e instanceof Error ? e : new Error(String(e))));
    return () => {
      c.removeEventListener("characteristicvaluechanged", listener);
      void c.stopNotifications().catch(() => undefined);
    };
  }

  onDisconnected(deviceId: string, callback: () => void): () => void {
    const d = device(deviceId);
    const listener = () => callback();
    d.addEventListener("gattserverdisconnected", listener);
    return () => d.removeEventListener("gattserverdisconnected", listener);
  }

  async disconnect(deviceId: string): Promise<void> {
    picked.get(deviceId)?.gatt?.disconnect();
  }
}

export type BluetoothState = "on" | "off" | "unauthorized" | "unsupported" | "unknown";

/** Web Bluetooth only says whether a usable adapter exists; "off" covers a missing or disabled one. */
export function watchBluetoothState(onChange: (state: BluetoothState) => void): () => void {
  const bt = webBluetooth();
  let active = true;
  if (!bt) onChange("unsupported");
  else if (!bt.getAvailability) onChange("on");
  else
    void bt
      .getAvailability()
      .then((ok) => active && onChange(ok ? "on" : "off"))
      .catch(() => active && onChange("unknown"));
  return () => {
    active = false;
  };
}

/**
 * Opens the browser's Bluetooth chooser (must follow a user tap). The chosen adapter is reported once;
 * closing the chooser reports nothing, which the connect screen shows as "no devices found".
 */
export function scanDevices(
  onDevice: (device: BleDeviceInfo) => void,
  onError: (e: Error) => void,
): () => void {
  const bt = webBluetooth();
  let active = true;
  if (!bt) {
    onError(new Error("Web Bluetooth is not supported in this browser"));
    return () => undefined;
  }
  bt.requestDevice({ acceptAllDevices: true, optionalServices: OBD_ADAPTER_SERVICES })
    .then((d) => {
      picked.set(d.id, d);
      if (active) onDevice({ id: d.id, name: d.name ?? null, serviceUuids: [], rssi: null });
    })
    .catch((e: unknown) => {
      // NotFoundError = the user closed the chooser without picking: not an error to show.
      if (active && !(e instanceof Error && e.name === "NotFoundError"))
        onError(e instanceof Error ? e : new Error(String(e)));
    });
  return () => {
    active = false;
  };
}
