// End-to-end against the Python simulator (see tools/simulator/README.md). Runs only with OBDSIM_PORT set.
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";

const port = process.env["OBDSIM_PORT"];
const host = process.env["OBDSIM_HOST"] ?? "127.0.0.1";

async function run(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...argv, "--host", host, "--port", String(port)], {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { code, out: out.join(""), err: err.join("") };
}

describe.skipIf(!port)("obda <-> obdsim (default config)", () => {
  it("vin", async () => {
    expect(await run(["vin"])).toEqual({ code: 0, out: "7E8  1D4GP00R55B123456\n", err: "" });
  });

  it("dtc", async () => {
    expect(await run(["dtc"])).toEqual({ code: 0, out: "7E8  P0301 P0420\n", err: "" });
  });

  it("pid 0C", async () => {
    expect(await run(["pid", "0C"])).toEqual({
      code: 0,
      out: "7E8  Хөдөлгүүрийн эргэлт: 1726 эрг/мин\n",
      err: "",
    });
  });
});
