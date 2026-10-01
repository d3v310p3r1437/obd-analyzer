// Validates the real knowledge-base content under data/ — keeps bad YAML out of main.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dtcEntrySchema, validateEntries } from "../src/index.js";
import { loadEntriesFromDir } from "../src/node/load.js";

const dataDir = fileURLToPath(new URL("../data/", import.meta.url));

describe("data/", () => {
  it("every YAML entry passes schema and content validation", async () => {
    const entries = await loadEntriesFromDir(dataDir);
    expect(entries.length).toBeGreaterThan(0);
    expect(validateEntries(entries)).toEqual([]);
  });

  it("every entry is still a draft until a mechanic reviews it (P1-10)", async () => {
    const entries = (await loadEntriesFromDir(dataDir)).map((e) => dtcEntrySchema.parse(e));
    for (const e of entries) {
      if (e.review.status === "reviewed") {
        expect(e.review.reviewer, e.code).toBeTruthy();
      }
    }
  });
});
