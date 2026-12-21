import { afterEach, describe, expect, it, vi } from "vitest";
import { OBD_ADAPTER_SERVICES, PlxLink, scanDevices, watchBluetoothState } from "../src/ble/plx-link.web";

const SERVICE = "0000fff0-0000-1000-8000-00805f9b34fb";
const NOTIFY = "0000fff1-0000-1000-8000-00805f9b34fb";
const WRITE = "0000fff2-0000-1000-8000-00805f9b34fb";

function fakeAdapter() {
  const written: number[][] = [];
  const notify = Object.assign(new EventTarget(), {
    uuid: NOTIFY,
    service: { uuid: SERVICE },
    properties: { write: false, writeWithoutResponse: false, notify: true, indicate: false },
    value: undefined as DataView | undefined,
    writeValueWithResponse: vi.fn(),
    writeValueWithoutResponse: vi.fn(),
    startNotifications: vi.fn(async () => notify),
    stopNotifications: vi.fn(async () => notify),
  });
  const write = Object.assign(new EventTarget(), {
    uuid: WRITE,
    service: { uuid: SERVICE },
    properties: { write: true, writeWithoutResponse: true, notify: false, indicate: false },
    writeValueWithResponse: vi.fn(async (d: Uint8Array) => void written.push([...d])),
    writeValueWithoutResponse: vi.fn(async (d: Uint8Array) => void written.push([...d])),
    startNotifications: vi.fn(),
    stopNotifications: vi.fn(),
  });
  const gatt = {
    connected: false,
    connect: vi.fn(async () => gatt),
    disconnect: vi.fn(),
    getPrimaryServices: async () => [{ uuid: SERVICE, getCharacteristics: async () => [notify, write] }],
  };
  const device = Object.assign(new EventTarget(), { id: "dev-1", name: "OBDII", gatt });
  return { device, notify, written, gatt };
}

function installBluetooth(bt: unknown) {
  vi.stubGlobal("navigator", { bluetooth: bt });
}

afterEach(() => vi.unstubAllGlobals());

describe("Web Bluetooth link", () => {
  it("asks the browser chooser for the known OBD adapter services and reports the pick", async () => {
    const { device } = fakeAdapter();
    const requestDevice = vi.fn(async (_options: unknown) => device);
    installBluetooth({ requestDevice });
    const found = await new Promise((resolve, reject) => scanDevices(resolve, reject));
    expect(found).toMatchObject({ id: "dev-1", name: "OBDII" });
    expect(requestDevice.mock.calls[0]?.[0]).toMatchObject({ acceptAllDevices: true });
    expect(OBD_ADAPTER_SERVICES).toContain(SERVICE);
  });

  it("treats a closed chooser as no result, and reports unsupported browsers", async () => {
    const e = new Error("cancelled");
    e.name = "NotFoundError";
    installBluetooth({ requestDevice: vi.fn(async () => Promise.reject(e)) });
    const onError = vi.fn();
    scanDevices(vi.fn(), onError);
    await new Promise((r) => setTimeout(r, 0));
    expect(onError).not.toHaveBeenCalled();

    installBluetooth(undefined);
    const states: string[] = [];
    watchBluetoothState((s) => states.push(s));
    expect(states).toEqual(["unsupported"]);
  });

  it("connects, discovers, writes and receives notifications", async () => {
    const { device, notify, written } = fakeAdapter();
    installBluetooth({ requestDevice: vi.fn(async () => device) });
    await new Promise((resolve, reject) => scanDevices(resolve, reject));
    const link = new PlxLink();
    await link.connect("dev-1", { timeoutMs: 1000 });
    const chars = await link.discover("dev-1");
    expect(chars.map((c) => c.uuid)).toEqual([NOTIFY, WRITE]);
    await link.write("dev-1", "fff0", "fff2", new Uint8Array([0x41, 0x54]), true);
    expect(written).toEqual([[0x41, 0x54]]);
    const got: number[][] = [];
    const stop = link.subscribe("dev-1", SERVICE, NOTIFY, (d) => got.push([...d]), vi.fn());
    notify.value = new DataView(new Uint8Array([0x3e]).buffer);
    notify.dispatchEvent(new Event("characteristicvaluechanged"));
    expect(got).toEqual([[0x3e]]);
    stop();
    const onGone = vi.fn();
    link.onDisconnected("dev-1", onGone);
    device.dispatchEvent(new Event("gattserverdisconnected"));
    expect(onGone).toHaveBeenCalled();
  });
});
