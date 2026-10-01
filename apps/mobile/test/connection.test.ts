import type { BleDeviceInfo } from "@obda/core";
import { describe, expect, it } from "vitest";
import { createConnectionStore, type ConnectionDeps } from "../src/connection/connection-store";
import { createGarageStore } from "../src/store/garage";
import { FakeBleElm, canCarResponses } from "./fake-ble-elm";

const DEVICES: BleDeviceInfo[] = [
  { id: "buds", name: "Galaxy Buds", serviceUuids: [], rssi: -40 },
  { id: "far", name: "vLinker MC-IOS", serviceUuids: [], rssi: -80 },
  { id: "near", name: "OBDII", serviceUuids: [], rssi: -50 },
];

function setup(overrides: Partial<ConnectionDeps> = {}, link = new FakeBleElm(canCarResponses())) {
  const garage = createGarageStore();
  let stopped = false;
  const deps: ConnectionDeps = {
    ensurePermissions: async () => "granted",
    bluetoothState: async () => "on",
    scan: (onDevice) => {
      DEVICES.forEach(onDevice);
      return () => {
        stopped = true;
      };
    },
    createLink: () => link,
    garage,
    retry: { attempts: 3, initialMs: 0, maxMs: 0 },
    ...overrides,
  };
  const store = createConnectionStore(deps);
  return { store, garage, link, wasStopped: () => stopped };
}

describe("scanning", () => {
  it("lists likely OBD adapters first, then by signal strength", async () => {
    const { store } = setup();
    await store.getState().startScan();
    expect(store.getState().phase).toBe("scanning");
    expect(store.getState().devices.map((d) => d.id)).toEqual(["near", "far", "buds"]);
  });

  it("stops on permission problems or Bluetooth off", async () => {
    const denied = setup({ ensurePermissions: async () => "denied" }).store;
    await denied.getState().startScan();
    expect(denied.getState()).toMatchObject({ phase: "error", error: "permission_denied" });

    const blocked = setup({ ensurePermissions: async () => "blocked" }).store;
    await blocked.getState().startScan();
    expect(blocked.getState().error).toBe("permission_blocked");

    const off = setup({ bluetoothState: async () => "off" }).store;
    await off.getState().startScan();
    expect(off.getState().error).toBe("bluetooth_off");

    const unauthorized = setup({ bluetoothState: async () => "unauthorized" }).store;
    await unauthorized.getState().startScan();
    expect(unauthorized.getState().error).toBe("permission_denied");
  });

  it("stopScan stops the scanner", async () => {
    const s = setup();
    await s.store.getState().startScan();
    s.store.getState().stopScan();
    expect(s.wasStopped()).toBe(true);
    expect(s.store.getState().phase).toBe("idle");
  });
});

describe("connecting", () => {
  it("connects, identifies the vehicle and adds it to the garage", async () => {
    const { store, garage, link } = setup();
    await store.getState().startScan();
    await store.getState().connect("near", { ignitionOn: true });
    const s = store.getState();
    expect(s.phase).toBe("connected");
    expect(s.error).toBeNull();
    expect(s.adapter).toMatchObject({ chip: "ELM327", version: "2.2", suspectedClone: false });
    expect(s.protocol).toMatchObject({ id: 6, can: true });
    expect(s.ecus.map((e) => [e.ecu, e.typicalRole])).toEqual([
      ["7E8", "engine"],
      ["7E9", "transmission"],
    ]);
    expect(s.vin).toEqual({ vin: "1D4GP00R55B123456", valid17: true });
    // A closed write gate is attached to the driver; writes stay blocked until clearDtcs opens it.
    expect(s.transportKind).toBe("ble");
    expect(s.writeGate?.tryConsume()).toBe(false);
    await expect(s.driver?.request("04")).rejects.toMatchObject({ code: "WRITE_BLOCKED" });
    expect(garage.getState().vehicles).toHaveLength(1);
    expect(garage.getState().vehicles[0]?.vinMasked).toBe("***********123456");
    expect(s.vehicleId).toBe(garage.getState().vehicles[0]?.id);
    // Only read-only requests were sent to the vehicle.
    expect(link.commands.filter((c) => !c.startsWith("AT") && c !== "STI")).toEqual(["0100", "0100", "0902"]);
  });

  it("selects an existing vehicle instead of adding a duplicate", async () => {
    const { store, garage } = setup();
    const id = garage.getState().addVehicle({ vin: "1D4GP00R55B123456", name: "Prius" });
    garage.getState().addVehicle({ vin: null, name: "Other" });
    garage.getState().select(garage.getState().vehicles[1]!.id);
    await store.getState().connect("near", { ignitionOn: true });
    expect(garage.getState().vehicles).toHaveLength(2);
    expect(garage.getState().selectedId).toBe(id);
    expect(store.getState().vehicleId).toBe(id);
  });

  it("without ignition confirmation it connects the adapter only and sends no vehicle requests (rule 4)", async () => {
    const { store, link, garage } = setup();
    await store.getState().connect("near", { ignitionOn: false });
    expect(store.getState()).toMatchObject({
      phase: "connected",
      vin: null,
      ecus: [],
      warning: "ignition_not_confirmed",
    });
    expect(link.commands.every((c) => c.startsWith("AT") || c === "STI")).toBe(true);
    expect(garage.getState().vehicles).toHaveLength(0);
  });

  it("vehicle not answering -> connected adapter with a warning", async () => {
    const link = new FakeBleElm({ "0100": "SEARCHING...\rUNABLE TO CONNECT" });
    const { store } = setup({}, link);
    await store.getState().connect("near", { ignitionOn: true });
    expect(store.getState()).toMatchObject({ phase: "connected", warning: "no_vehicle_response" });
  });

  it("a JDM car without a VIN is still added", async () => {
    const link = new FakeBleElm({ "0100": "7E8 06 41 00 80 00 00 00" });
    const { store, garage } = setup({}, link);
    await store.getState().connect("near", { ignitionOn: true });
    expect(store.getState().vin).toBeNull();
    expect(garage.getState().vehicles).toMatchObject([{ vin: null, name: null }]);
  });

  it("retries the BLE connection and reports failure", async () => {
    const link = new FakeBleElm(canCarResponses());
    link.connectFailures = 2;
    const ok = setup({}, link).store;
    await ok.getState().connect("near", { ignitionOn: true });
    expect(ok.getState().phase).toBe("connected");

    const bad = new FakeBleElm();
    bad.connectFailures = 10;
    const failing = setup({}, bad).store;
    await failing.getState().connect("near", { ignitionOn: true });
    expect(failing.getState()).toMatchObject({ phase: "error", error: "connect_failed" });
  });

  it("reports devices that are not ELM327 adapters", async () => {
    const link = new FakeBleElm({ ATZ: "\r\rHELLO" });
    const { store } = setup({}, link);
    await store.getState().connect("near", { ignitionOn: true });
    expect(store.getState()).toMatchObject({ phase: "error", error: "not_elm" });
  });

  it("disconnect resets the state and closes the transport", async () => {
    const { store } = setup();
    await store.getState().connect("near", { ignitionOn: true });
    expect(store.getState().driver).not.toBeNull();
    await store.getState().disconnect();
    expect(store.getState()).toMatchObject({ phase: "idle", driver: null, adapter: null, vin: null });
  });
});
