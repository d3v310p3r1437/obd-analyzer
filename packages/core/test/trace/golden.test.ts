// Golden tests: every trace under tools/simulator/traces/ is replayed through scanVehicle and the
// result is compared with the `.golden.json` file next to it. Add a real recording (P0-08), run
// `pnpm --filter @obda/core test -- -u` once, review the generated JSON, and commit both.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSession, TraceRequester, parseTrace } from "../../src/index.js";

const tracesDir = fileURLToPath(new URL("../../../../tools/simulator/traces/", import.meta.url));

function findTraces(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return findTraces(path);
    return name.endsWith(".log") ? [path] : [];
  });
}

const traces = findTraces(tracesDir);

describe("trace replay golden tests", () => {
  it("finds at least the synthetic example trace", () => {
    expect(traces.length).toBeGreaterThan(0);
  });

  it.each(traces.map((p) => [relative(tracesDir, p).replace(/\\/g, "/"), p]))("%s", async (_name, path) => {
    const trace = parseTrace(readFileSync(path, "utf8"));
    const session = new DiagnosticSession(new TraceRequester(trace), { minIntervalMs: 0 });
    const scan = await session.scanVehicle();
    await expect(`${JSON.stringify(scan, null, 2)}\n`).toMatchFileSnapshot(
      path.replace(/\.log$/, ".golden.json"),
    );
  });
});
