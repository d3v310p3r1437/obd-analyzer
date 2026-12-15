// Validates the real profiles under profiles/ — keeps bad YAML out of main (profiles arrive in P2-03).
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildProfilesJson, validateProfileFiles } from "../src/index.js";
import { loadProfileFilesFromDir } from "../src/node/load.js";

const profilesDir = fileURLToPath(new URL("../profiles/", import.meta.url));

describe("profiles/", () => {
  it("every YAML profile passes schema, cross-reference and file layout rules", async () => {
    expect(validateProfileFiles(await loadProfileFilesFromDir(profilesDir))).toEqual([]);
  });

  it("builds into a bundle", async () => {
    const files = await loadProfileFilesFromDir(profilesDir);
    const bundle = JSON.parse(
      buildProfilesJson(
        files.map((f) => f.data),
        "test",
      ),
    ) as { count: number };
    expect(bundle.count).toBe(files.length);
  });
});
