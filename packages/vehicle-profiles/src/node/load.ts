// Node-only: reads profile YAML files. Not exported from the package root (React Native safe).

import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parse } from "yaml";
import type { ProfileFile } from "../validate.js";

async function yamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await yamlFiles(path)));
    else if (/\.ya?ml$/.test(entry.name)) out.push(path);
  }
  return out.sort();
}

/**
 * Reads every .yaml/.yml file under `dir` (recursive). Each file holds exactly one profile (a YAML
 * mapping). Returned data is unvalidated; `path` is relative to `dir` with "/" separators (for
 * `validateProfileFiles`).
 */
export async function loadProfileFilesFromDir(dir: string): Promise<ProfileFile[]> {
  const files: ProfileFile[] = [];
  for (const file of await yamlFiles(dir)) {
    const data: unknown = parse(await readFile(file, "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new Error(`${file}: expected one profile (a YAML mapping) per file`);
    }
    files.push({ path: relative(dir, file).split(sep).join("/"), data });
  }
  return files;
}

/** Unvalidated profile objects from every YAML file under `dir`. */
export async function loadProfilesFromDir(dir: string): Promise<unknown[]> {
  return (await loadProfileFilesFromDir(dir)).map((f) => f.data);
}
