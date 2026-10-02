// End-to-end: the app's connection + DTC stores against the real Python obdsim over TCP.
// Uses the app's real WebSocket connector (Node 22+ has a global WebSocket).
//   OBDSIM_WS_PORT            default car (engine running)  -> clearing must be refused
//   OBDSIM_ENGINE_OFF_WS_PORT engine-off car (0 rpm, stopped) -> clearing succeeds
// CI starts both; locally see tools/simulator/README.md.
import { DiagnosticSession, ElmDriver } from "@obda/core";
import { createKb } from "@obda/dtc-kb";
import { afterEach, describe, expect, it } from "vitest";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDtcStore } from "../src/dtc/dtc-store";
import { createLiveStore } from "../src/live/live-store";
import { createReportStore } from "../src/report/report-store";
import { createSimulatorTransport } from "../src/sim/ws-connector";
import { createGarageStore } from "../src/store/garage";

const host = process.env["OBDSIM_HOST"] ?? "127.0.0.1";
const runningPort = process.env["OBDSIM_WS_PORT"];
const engineOffPort = process.env["OBDSIM_ENGINE_OFF_WS_PORT"];

function stores() {
  const conn = createConnectionStore({
    ensurePermissions: async () => "granted",
    bluetoothState: async () => "on",
    scan: () => () => undefined,
    createLink: () => {
      throw new Error("BLE not used");
    },
    garage: createGarageStore(),
    createSocketTransport: createSimulatorTransport,
  });
  const dtc = createDtcStore({
    kb: createKb([]),
    getReader: () => new DiagnosticSession(conn.getState().driver!),
    getClearer: () => ({
      clearer: new DiagnosticSession(conn.getState().driver!, { writeGate: conn.getState().writeGate! }),
      isSimulator: conn.getState().transportKind === "simulator",
    }),
    liveWritesEnabled: false,
  });
  return { conn, dtc };
}

const storedCodes = (dtc: ReturnType<typeof stores>["dtc"]) =>
  dtc
    .getState()
    .sections.find((x) => x.kind === "stored")
    ?.ecus.flatMap((e) => e.items.map((i) => i.code)) ?? [];

describe("app flow <-> obdsim", () => {
  let current: ReturnType<typeof stores> | undefined;
  afterEach(async () => {
    await current?.conn.getState().disconnect();
  });

  it.skipIf(!runningPort)(
    "engine running: identifies the simulator but refuses to clear",
    async () => {
      current = stores();
      const { conn, dtc } = current;
      await conn.getState().connectSimulator({ host, port: Number(runningPort), ignitionOn: true });
      expect(conn.getState()).toMatchObject({ phase: "connected", transportKind: "simulator", error: null });
      expect(conn.getState().vin?.vin).toBe("1D4GP00R55B123456");
      expect(conn.getState().driver).toBeInstanceOf(ElmDriver);

      await dtc.getState().read();
      expect(storedCodes(dtc)).toEqual(["P0301", "P0420"]);
      await dtc.getState().clear({ userConfirmed: true });
      expect(dtc.getState()).toMatchObject({ clearStatus: "refused", clearRefusal: "engine_running" });
      await dtc.getState().read();
      expect(storedCodes(dtc)).toEqual(["P0301", "P0420"]);
    },
    30000,
  );

  it.skipIf(!runningPort)(
    "live data: streams RPM and speed from the simulator",
    async () => {
      current = stores();
      const { conn } = current;
      await conn.getState().connectSimulator({ host, port: Number(runningPort), ignitionOn: true });
      const live = createLiveStore({ getStreamer: () => new DiagnosticSession(conn.getState().driver!) });
      await live.getState().loadSupported();
      expect(live.getState().supported).toEqual([0x05, 0x0c, 0x0d]);
      live.getState().toggle(0x0c);
      live.getState().toggle(0x0d);
      live.getState().setHz(10);
      const run = live.getState().start();
      await new Promise((r) => setTimeout(r, 600));
      await live.getState().stop();
      await run;
      expect(live.getState().series["7E8:12:value"]?.v.length).toBeGreaterThanOrEqual(3);
      expect(live.getState().series["7E8:12:value"]?.v[0]).toBe(1726);
      expect(live.getState().latest["7E8:13"]?.pid.fields[0]?.value).toBe(0);
    },
    30000,
  );

  it.skipIf(!runningPort)(
    "report: real scan from the simulator renders with a masked VIN",
    async () => {
      current = stores();
      const { conn } = current;
      await conn.getState().connectSimulator({ host, port: Number(runningPort), ignitionOn: true });
      const html: string[] = [];
      const report = createReportStore({
        getScanner: () => new DiagnosticSession(conn.getState().driver!),
        kb: createKb([]),
        getVehicleName: () => "Sim",
        getAdapter: () => "obdsim",
        t: () => (key: string) => key,
        getLanguage: () => "mn",
        print: async (h) => (html.push(h), "file:///r.pdf"),
        share: async () => undefined,
      });
      await report.getState().generate({ includeFullVin: false });
      expect(report.getState().status).toBe("done");
      expect(html[0]).toContain("***********123456");
      expect(html[0]).not.toContain("1D4GP00R55B123456");
      expect(html[0]).toContain("P0301");
      expect(html[0]).toContain("ISO 15765-4");
    },
    30000,
  );

  it.skipIf(!engineOffPort)(
    "engine off: clears and the re-read is empty",
    async () => {
      current = stores();
      const { conn, dtc } = current;
      await conn.getState().connectSimulator({ host, port: Number(engineOffPort), ignitionOn: true });
      expect(conn.getState()).toMatchObject({ phase: "connected", transportKind: "simulator" });
      await dtc.getState().clear({ userConfirmed: true });
      expect(dtc.getState()).toMatchObject({
        clearStatus: "done",
        clearResults: [{ ecu: "7E8", cleared: true }],
      });
      expect(storedCodes(dtc)).toEqual([]);
    },
    30000,
  );
});
