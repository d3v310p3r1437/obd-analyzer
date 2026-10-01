// Node-only: reads YAML content files. Not exported from the package root (React Native safe).

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

async function yamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await yamlFiles(path)));
    else if (/\.ya?ml$/.test(entry.name)) out.push(path);
  }
  return out.sort();
}

/** Each YAML file holds a list of entries. Returned entries are unvalidated. */
export async function loadEntriesFromDir(dir: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  for (const file of await yamlFiles(dir)) {
    const doc: unknown = parse(await readFile(file, "utf8"));
    if (!Array.isArray(doc)) throw new Error(`${file}: expected a YAML list of entries`);
    entries.push(...doc);
  }
  return entries;
}
