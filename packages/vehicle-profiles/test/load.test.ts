import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { validateProfileFiles, vehicleProfileSchema } from "../src/index.js";
import { loadProfileFilesFromDir, loadProfilesFromDir } from "../src/node/load.js";

const fixturesDir = fileURLToPath(new URL("./fixtures/profiles/", import.meta.url));

describe("loadProfileFilesFromDir", () => {
  let tmp: string | undefined;
  afterEach(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it("reads one profile per YAML file with paths relative to the directory", async () => {
    const files = await loadProfileFilesFromDir(fixturesDir);
    expect(files.map((f) => f.path)).toEqual(["toyota/test-prius.yaml"]);
    expect(validateProfileFiles(files)).toEqual([]);
  });

  it("parses YAML hex integers (0x7E0) as CAN ids", async () => {
    const [p] = (await loadProfilesFromDir(fixturesDir)).map((d) => vehicleProfileSchema.parse(d));
    expect(p?.ecus.map((e) => [e.tx, e.rx])).toEqual([
      [0x7e0, 0x7e8],
      [0x7e3, 0x7eb],
    ]);
  });

  it("rejects a file that is not a single mapping", async () => {
    tmp = await mkdtemp(join(tmpdir(), "vehicle-profiles-"));
    await mkdir(join(tmp, "toyota"));
    await writeFile(join(tmp, "toyota", "list.yaml"), "- id: a\n- id: b\n");
    await expect(loadProfileFilesFromDir(tmp)).rejects.toThrow();
  });

  it("ignores non-YAML files", async () => {
    tmp = await mkdtemp(join(tmpdir(), "vehicle-profiles-"));
    await writeFile(join(tmp, "README.md"), "# x\n");
    expect(await loadProfileFilesFromDir(tmp)).toEqual([]);
  });
});
