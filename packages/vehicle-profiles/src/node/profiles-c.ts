// Node-only: renders the firmware C profile sets from YAML (scripts/build-profiles-c.ts and the drift tests).
// Not exported from the package root (React Native safe).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateProfilesC, type OmittedItem } from "../c-gen.js";
import { validateProfileFiles } from "../validate.js";
import { loadProfileFilesFromDir } from "./load.js";

/** Repository root (packages/vehicle-profiles/src/node → ../../../../). */
export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export interface ProfileCSet {
  setName: string;
  /** YAML directory, repo-relative. */
  sourceDir: string;
  /** Output directory for <setName>.h/.c, repo-relative; always under firmware/profiles/. */
  outDir: string;
}

/**
 * The real profiles, and a test-only set for the firmware host tests (invented values, never linked into the
 * firmware image).
 */
export const PROFILE_C_SETS: readonly ProfileCSet[] = [
  { setName: "obda_profiles", sourceDir: "packages/vehicle-profiles/profiles", outDir: "firmware/profiles" },
  {
    setName: "obda_profiles_fixture",
    sourceDir: "packages/vehicle-profiles/test/fixtures/c-gen",
    outDir: "firmware/profiles/test",
  },
];

export interface RenderedFile {
  /** Repo-relative path with "/" separators. */
  path: string;
  content: string;
}

export interface RenderedSet {
  files: RenderedFile[];
  omitted: OmittedItem[];
  sourceSha256: string;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function renderProfileCSet(set: ProfileCSet, root: string = REPO_ROOT): Promise<RenderedSet> {
  const underProfiles = set.outDir === "firmware/profiles" || set.outDir.startsWith("firmware/profiles/");
  if (!underProfiles || set.outDir.split("/").includes("..")) {
    throw new Error(`${set.setName}: output must stay under firmware/profiles/`);
  }
  const files = await loadProfileFilesFromDir(join(root, set.sourceDir));
  const issues = validateProfileFiles(files);
  if (issues.length > 0) {
    throw new Error(issues.map((i) => `${i.profile} [${i.rule}] ${i.message}`).join("\n"));
  }
  const out = generateProfilesC(
    files.map((f) => f.data),
    { setName: set.setName, sourceLabel: set.sourceDir, sha256: sha256Hex },
  );
  return {
    files: [
      { path: `${set.outDir}/${set.setName}.h`, content: out.header },
      { path: `${set.outDir}/${set.setName}.c`, content: out.source },
    ],
    omitted: out.omitted,
    sourceSha256: out.sourceSha256,
  };
}

/** Paths whose committed content differs from a fresh render (missing files count as different). */
export async function staleProfileCFiles(root: string = REPO_ROOT): Promise<string[]> {
  const stale: string[] = [];
  for (const set of PROFILE_C_SETS) {
    for (const file of (await renderProfileCSet(set, root)).files) {
      const current = await readFile(join(root, file.path), "utf8").catch(() => undefined);
      if (current !== file.content) stale.push(file.path);
    }
  }
  return stale;
}
