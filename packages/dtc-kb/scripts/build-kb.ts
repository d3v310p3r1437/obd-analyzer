// Validates data/**/*.yaml and writes dist/dtc-kb.json + dist/dtc-kb.sql.
//   pnpm --filter @obda/dtc-kb build:kb            (version = content hash)
//   KB_VERSION=2026.10.01 pnpm --filter @obda/dtc-kb build:kb
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildKbJson, buildKbSql, validateEntries } from "../src/index.js";
import { loadEntriesFromDir } from "../src/node/load.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const entries = await loadEntriesFromDir(`${root}data`);
const issues = validateEntries(entries);
if (issues.length > 0) {
  for (const i of issues) console.error(`${i.code} [${i.rule}] ${i.message}`);
  console.error(`\n${issues.length} асуудал олдлоо — build зогслоо.`);
  process.exit(1);
}

const contentHash = createHash("sha256").update(buildKbJson(entries, "")).digest("hex").slice(0, 12);
const version = process.env["KB_VERSION"] ?? `content-${contentHash}`;
await mkdir(`${root}dist`, { recursive: true });
await writeFile(`${root}dist/dtc-kb.json`, buildKbJson(entries, version));
await writeFile(`${root}dist/dtc-kb.sql`, buildKbSql(entries, version));
console.log(`dtc-kb: ${entries.length} код, хувилбар ${version} → dist/dtc-kb.json, dist/dtc-kb.sql`);
