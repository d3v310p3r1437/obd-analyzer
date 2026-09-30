// Integration test against the Python ELM327 emulator (tools/simulator).
// Runs only when OBDSIM_PORT is set, e.g.:
//   docker run --rm -p 35000:35000 -v "$PWD/tools/simulator:/src" -w /src python:3.11-slim \
//     sh -c "pip install -e . && python -m obdsim --host 0.0.0.0"
//   OBDSIM_PORT=35000 pnpm --filter @obda/core-node test
import { describe, expect, it } from "vitest";
import { BufferedReader, utf8Decode, utf8Encode } from "@obda/core";
import { TcpTransport } from "../src/index.js";

const port = process.env["OBDSIM_PORT"];
const host = process.env["OBDSIM_HOST"] ?? "127.0.0.1";

describe.skipIf(!port)("TcpTransport <-> obdsim", () => {
  it("ATZ returns the ELM327 banner and 010C returns RPM", async () => {
    const t = new TcpTransport({ host, port: Number(port) });
    await t.open({ timeoutMs: 2000 });
    const r = new BufferedReader(t);
    const cmd = async (c: string): Promise<string> => {
      await t.write(utf8Encode(`${c}\r`));
      return utf8Decode(await r.readUntil(0x3e, { timeoutMs: 2000 }));
    };
    try {
      expect(await cmd("ATZ")).toContain("ELM327 v1.5");
      await cmd("ATE0");
      expect(await cmd("010C")).toContain("41 0C");
    } finally {
      await t.close();
    }
  });
});
