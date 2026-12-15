// Validates profiles/**/*.yaml and writes dist/vehicle-profiles.json.
//   pnpm --filter @obda/vehicle-profiles build:profiles             (version = content hash)
//   PROFILES_VERSION=2026.12.01 pnpm --filter @obda/vehicle-profiles build:profiles
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildProfilesJson, validateProfileFiles } from "../src/index.js";
import { loadProfileFilesFromDir } from "../src/node/load.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = await loadProfileFilesFromDir(`${root}profiles`);
const issues = validateProfileFiles(files);
if (issues.length > 0) {
  for (const i of issues) console.error(`${i.profile} [${i.rule}] ${i.message}`);
  console.error(`\n${issues.length} асуудал олдлоо — build зогслоо.`);
  process.exit(1);
}

const profiles = files.map((f) => f.data);
const contentHash = createHash("sha256").update(buildProfilesJson(profiles, "")).digest("hex").slice(0, 12);
const version = process.env["PROFILES_VERSION"] ?? `content-${contentHash}`;
await mkdir(`${root}dist`, { recursive: true });
await writeFile(`${root}dist/vehicle-profiles.json`, buildProfilesJson(profiles, version));
console.log(`vehicle-profiles: ${profiles.length} профайл, хувилбар ${version} → dist/vehicle-profiles.json`);
