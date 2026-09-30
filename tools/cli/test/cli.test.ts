import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { fakeElm } from "./fake-elm.js";

const SIM = {
  "0902": "7E8 10 14 49 02 01 31 44 34\r7E8 21 47 50 30 30 52 35 35\r7E8 22 42 31 32 33 34 35 36",
  "03": "7E8 06 43 02 03 01 04 20\r7E9 02 43 00",
  "010C": "SEARCHING...\r7E8 04 41 0C 1A F8",
  "0100": "7E8 06 41 00 08 18 00 00",
};

async function run(argv: string[], responses: Record<string, string> = SIM) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    createTransport: () => fakeElm(responses),
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe("obda CLI", () => {
  it("obda vin", async () => {
    const r = await run(["vin"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("7E8  1D4GP00R55B123456\n");
  });

  it("obda dtc", async () => {
    const r = await run(["dtc"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("7E8  P0301 P0420\n7E9  (алдааны код байхгүй)\n");
  });

  it("obda pid 0C", async () => {
    const r = await run(["pid", "0C"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("7E8  Хөдөлгүүрийн эргэлт: 1726 эрг/мин\n");
  });

  it("obda pid 00 lists supported PIDs", async () => {
    const r = await run(["pid", "00"]);
    expect(r.out).toBe("7E8  Дэмжигдсэн PID 01-20: 05 0C 0D\n");
  });

  it("--json output", async () => {
    const r = await run(["dtc", "--json"]);
    expect(JSON.parse(r.out)).toEqual([
      { ecu: "7E8", dtcs: ["P0301", "P0420"] },
      { ecu: "7E9", dtcs: [] },
    ]);
  });

  it("obda vin keeps a JDM chassis number and says it is not a 17-character VIN", async () => {
    // "ZVW30-1234567" + NUL padding, 20 bytes after 49 02 01 -> multi-frame
    const frames = [
      "7E8 10 14 49 02 01 5A 56 57",
      "7E8 21 33 30 2D 31 32 33 34",
      "7E8 22 35 36 37 00 00 00 00",
    ];
    const r = await run(["vin"], { "0902": frames.join(String.fromCharCode(13)) });
    expect(r.code).toBe(0);
    expect(r.out.trimEnd()).toBe("7E8  ZVW30-1234567 (17 тэмдэгтэй VIN биш — JDM арлын дугаар байж болно)");
  });

  it("obda dtc shows per-ECU negative responses", async () => {
    const r = await run(["dtc"], { "03": "7E8 06 43 02 03 01 04 20\r7E9 03 7F 03 11" });
    expect(r.code).toBe(0);
    expect(r.out).toBe("7E8  P0301 P0420\n7E9  ECU татгалзсан (NRC 0x11)\n");
  });

  it("reports no response", async () => {
    const r = await run(["pid", "42"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("хариу ирсэнгүй");
  });

  it("reports adapter errors with exit code 2", async () => {
    const r = await run(["vin"], { "0902": "UNABLE TO CONNECT" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("UNABLE TO CONNECT");
  });

  it.each([[[]], [["help"]], [["--help"]]])("prints usage for %j", async (argv) => {
    const r = await run(argv);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Хэрэглээ: obda");
  });

  it.each([[["nope"]], [["pid"]], [["pid", "ZZ"]], [["pid", "100"]], [["vin", "--port", "x"]]])(
    "rejects bad arguments %j",
    async (argv) => {
      const r = await run(argv);
      expect(r.code).toBe(64);
      expect(r.err).not.toBe("");
    },
  );
});
