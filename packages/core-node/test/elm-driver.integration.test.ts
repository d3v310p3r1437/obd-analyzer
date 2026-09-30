// ElmDriver over TCP against the Python ELM327 emulator. Runs only when OBDSIM_PORT is set.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DiagnosticSession, ElmDriver, bytesToHex } from "@obda/core";
import { TcpTransport } from "../src/index.js";

const port = process.env["OBDSIM_PORT"];
const host = process.env["OBDSIM_HOST"] ?? "127.0.0.1";

describe.skipIf(!port)("ElmDriver <-> obdsim", () => {
  let transport: TcpTransport;

  beforeEach(async () => {
    transport = new TcpTransport({ host, port: Number(port) });
    await transport.open({ timeoutMs: 2000 });
  });

  afterEach(async () => {
    await transport.close();
  });

  it("initialises, detects CAN 11/500 and flags the v1.5 banner", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 2000 });
    const info = await d.initialize();
    expect(info.vehicleResponded).toBe(true);
    expect(info.protocol).toMatchObject({ id: 6, auto: true, can: true, idBits: 11 });
    expect(info.adapter).toMatchObject({ chip: "ELM327", version: "1.5", suspectedClone: true });
  });

  it("reads RPM, multi-frame VIN and DTCs", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 2000 });
    await d.initialize();
    const rpm = await d.request("010C");
    expect(rpm.map((r) => [r.ecu, bytesToHex(r.payload)])).toEqual([["7E8", "410c1af8"]]);
    const vin = await d.request("0902");
    expect(String.fromCharCode(...vin[0]!.payload.slice(3))).toBe("1D4GP00R55B123456");
    const dtc = await d.request("03");
    expect(bytesToHex(dtc[0]!.payload)).toBe("430203010420");
    await expect(d.request("0142")).resolves.toEqual([]);
    await expect(d.readVoltage()).resolves.toBe(12.6);
  });

  it("scanVehicle collects VIN, DTCs and supported PIDs", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 2000 });
    await d.initialize();
    const scan = await new DiagnosticSession(d).scanVehicle();
    expect(scan.errors).toEqual([]);
    expect(scan.ecus).toEqual(["7E8"]);
    expect(scan.supportedPids).toEqual([0x05, 0x0c, 0x0d]);
    expect(scan.vin).toEqual([{ ecu: "7E8", value: { vin: "1D4GP00R55B123456", valid17: true } }]);
    expect(scan.dtcs.stored).toEqual([{ ecu: "7E8", dtcs: ["P0301", "P0420"] }]);
  });
});
