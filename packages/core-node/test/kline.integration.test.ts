// ElmDriver against obdsim configured as a K-Line (KWP fast init) vehicle.
// Runs only when OBDSIM_KLINE_PORT is set, e.g.:
//   python -m obdsim --config obdsim/configs/kline-kwp.yaml --elm-port 35001
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DiagnosticSession, ElmDriver, bytesToHex, groupDtcsByEcu, readMode09 } from "@obda/core";
import { TcpTransport } from "../src/index.js";

const port = process.env["OBDSIM_KLINE_PORT"];
const host = process.env["OBDSIM_HOST"] ?? "127.0.0.1";

describe.skipIf(!port)("ElmDriver <-> obdsim (K-Line KWP)", () => {
  let transport: TcpTransport;

  beforeEach(async () => {
    transport = new TcpTransport({ host, port: Number(port) });
    await transport.open({ timeoutMs: 2000 });
  });

  afterEach(async () => {
    await transport.close();
  });

  it("auto search detects KWP fast init and reads RPM", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 3000 });
    const info = await d.initialize();
    expect(info.protocol).toMatchObject({ id: 5, can: false, auto: true });
    const rpm = await d.request("010C");
    expect(rpm.map((r) => [r.ecu, bytesToHex(r.payload)])).toEqual([["10", "410c0bb8"]]);
  });

  it("fixed protocol with BUS INIT, multi-message DTCs and VIN", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 3000, protocol: 5 });
    await d.initialize();
    const dtcs = groupDtcsByEcu(await d.request("03"), "stored", { can: false });
    expect(dtcs).toEqual([{ ecu: "10", dtcs: ["P0171", "P0300", "P0420", "P0133"] }]);
    const vin = readMode09(await d.request("0902"), "vin", { can: false });
    expect(vin).toEqual([{ ecu: "10", value: { vin: "JT1AB00C0D1234567", valid17: true } }]);
  });

  it("scanVehicle works over K-Line", async () => {
    const d = new ElmDriver(transport, { timeoutMs: 3000 });
    await d.initialize();
    const scan = await new DiagnosticSession(d).scanVehicle();
    expect(scan.errors).toEqual([]);
    expect(scan.protocol).toMatchObject({ id: 5, can: false });
    expect(scan.ecus).toEqual(["10"]);
    expect(scan.vin[0]).toMatchObject({ ecu: "10", value: { vin: "JT1AB00C0D1234567" } });
    expect(scan.dtcs.stored).toEqual([{ ecu: "10", dtcs: ["P0171", "P0300", "P0420", "P0133"] }]);
  });
});
