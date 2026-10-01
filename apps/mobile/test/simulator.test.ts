import { MemoryTransport, utf8Decode, utf8Encode } from "@obda/core";
import { createKb } from "@obda/dtc-kb";
import { describe, expect, it } from "vitest";
import { createConnectionStore, type ConnectionDeps } from "../src/connection/connection-store";
import { createDtcStore } from "../src/dtc/dtc-store";
import { DiagnosticSession } from "@obda/core";
import { createGarageStore } from "../src/store/garage";
import { canCarResponses } from "./fake-ble-elm";

/** ELM-like in-memory TCP endpoint; `simulator` decides how AT#OBDSIM is answered. */
function fakeTcp(simulator: boolean, extra: Record<string, string> = {}) {
  const responses: Record<string, string> = {
    ...canCarResponses(),
    "010C": "7E8 04 41 0C 00 00",
    "010D": "7E8 03 41 0D 00",
    "03": "7E8 04 43 01 03 01",
    "04": "7E8 01 44",
    ...extra,
  };
  const sent: string[] = [];
  const t = new MemoryTransport((w) => {
    const cmd = utf8Decode(w).trim().toUpperCase().replace(/\s+/g, "");
    sent.push(cmd);
    const defaults: Record<string, string> = {
      ATZ: "\r\rELM327 v1.5",
      ATI: "ELM327 v1.5",
      ATDPN: "A6",
      "AT#OBDSIM": simulator ? "OBDSIM v0.1" : "?",
    };
    const body = responses[cmd] ?? defaults[cmd] ?? (cmd.startsWith("AT") ? "OK" : "NO DATA");
    return utf8Encode(`${body}\r\r>`);
  });
  return { t, sent };
}

function setup(transport: MemoryTransport | null) {
  const garage = createGarageStore();
  const deps: ConnectionDeps = {
    ensurePermissions: async () => "granted",
    bluetoothState: async () => "on",
    scan: () => () => undefined,
    createLink: () => {
      throw new Error("BLE not used");
    },
    garage,
    ...(transport && { createSocketTransport: () => transport }),
  };
  return createConnectionStore(deps);
}

describe("connectSimulator", () => {
  it("marks the connection as simulator only after the obdsim handshake", async () => {
    const { t } = fakeTcp(true);
    const store = setup(t);
    await store.getState().connectSimulator({ host: "10.0.2.2", port: 35000, ignitionOn: true });
    expect(store.getState()).toMatchObject({
      phase: "connected",
      transportKind: "simulator",
      deviceId: "10.0.2.2:35000",
    });
    expect(store.getState().vin?.vin).toBe("1D4GP00R55B123456");
  });

  it("a network device that fails the handshake ('?') is treated as a real vehicle", async () => {
    const { t } = fakeTcp(false);
    const store = setup(t);
    await store.getState().connectSimulator({ host: "192.168.0.10", port: 35000, ignitionOn: true });
    expect(store.getState()).toMatchObject({ phase: "connected", transportKind: "network" });
  });

  it("clearing is refused on a real Wi-Fi adapter without the live flag, allowed on the simulator", async () => {
    const kb = createKb([]);
    for (const [simulator, expected] of [
      [false, { clearStatus: "refused", clearRefusal: "live_writes_disabled" }],
      [true, { clearStatus: "done" }],
    ] as const) {
      const { t, sent } = fakeTcp(simulator);
      const conn = setup(t);
      await conn.getState().connectSimulator({ host: "h", port: 1, ignitionOn: true });
      const dtc = createDtcStore({
        kb,
        getReader: () => new DiagnosticSession(conn.getState().driver!, { minIntervalMs: 0 }),
        getClearer: () => ({
          clearer: new DiagnosticSession(conn.getState().driver!, {
            minIntervalMs: 0,
            writeGate: conn.getState().writeGate!,
          }),
          isSimulator: conn.getState().transportKind === "simulator",
        }),
        liveWritesEnabled: false,
      });
      await dtc.getState().clear({ userConfirmed: true });
      expect(dtc.getState()).toMatchObject(expected);
      expect(sent.includes("04")).toBe(simulator);
    }
  });

  it("connection failures and missing TCP support", async () => {
    const t = new MemoryTransport();
    t.open = async () => Promise.reject(new Error("ECONNREFUSED"));
    const store = setup(t);
    await store.getState().connectSimulator({ host: "h", port: 1, ignitionOn: true });
    expect(store.getState()).toMatchObject({ phase: "error", error: "connect_failed" });

    const noTcp = setup(null);
    await noTcp.getState().connectSimulator({ host: "h", port: 1, ignitionOn: true });
    expect(noTcp.getState()).toMatchObject({ phase: "error", error: "connect_failed" });
  });
});
