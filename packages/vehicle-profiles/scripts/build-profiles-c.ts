// Validates the YAML profiles and writes the firmware C tables under firmware/profiles/ (generated, committed).
//   pnpm --filter @obda/vehicle-profiles build:profiles:c           write the files
//   pnpm --filter @obda/vehicle-profiles build:profiles:c --check   fail when a committed file is out of date
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PROFILE_C_SETS, REPO_ROOT, renderProfileCSet, staleProfileCFiles } from "../src/node/profiles-c.js";

if (process.argv.includes("--check")) {
  const stale = await staleProfileCFiles();
  if (stale.length > 0) {
    for (const path of stale) console.error(`хуучирсан: ${path}`);
    console.error(
      "\nfirmware/profiles/ нь YAML-тай таарахгүй байна — `pnpm --filter @obda/vehicle-profiles build:profiles:c` ажиллуул.",
    );
    process.exit(1);
  }
  console.log("firmware/profiles/: YAML-тай таарч байна.");
} else {
  for (const set of PROFILE_C_SETS) {
    const rendered = await renderProfileCSet(set);
    for (const file of rendered.files) {
      await mkdir(dirname(join(REPO_ROOT, file.path)), { recursive: true });
      await writeFile(join(REPO_ROOT, file.path), file.content);
      console.log(`→ ${file.path}`);
    }
    for (const o of rendered.omitted)
      console.log(`  орхисон: ${o.profile} ${o.item} — ${o.reasons.join("; ")}`);
  }
}
