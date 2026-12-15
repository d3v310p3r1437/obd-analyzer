import { describe, expect, it } from "vitest";
import { buildProfilesJson, parseProfileBundle } from "../src/index.js";
import { profile } from "./fixtures.js";

describe("buildProfilesJson", () => {
  it("sorts by id, counts and fills defaults", () => {
    const { features: _f, ...noFeatures } = profile({ id: "test-b" });
    const json = buildProfilesJson([noFeatures, profile({ id: "test-a" })], "v1");
    const bundle = JSON.parse(json) as {
      version: string;
      count: number;
      profiles: { id: string; features: unknown }[];
    };
    expect(bundle.version).toBe("v1");
    expect(bundle.count).toBe(2);
    expect(bundle.profiles.map((p) => p.id)).toEqual(["test-a", "test-b"]);
    expect(bundle.profiles[1]?.features).toEqual({});
    expect(json.endsWith("}\n")).toBe(true);
  });

  it("refuses invalid profiles", () => {
    expect(() => buildProfilesJson([profile(), profile()], "v1")).toThrow();
    expect(() => buildProfilesJson([{ id: "x" }], "v1")).toThrow();
  });

  it("builds an empty bundle", () => {
    expect(JSON.parse(buildProfilesJson([], "v0"))).toEqual({ version: "v0", count: 0, profiles: [] });
  });
});

describe("parseProfileBundle", () => {
  it("round-trips a built bundle", () => {
    const bundle = parseProfileBundle(JSON.parse(buildProfilesJson([profile()], "v1")));
    expect(bundle.version).toBe("v1");
    expect(bundle.profiles).toEqual([profile()]);
  });

  it("rejects a count mismatch, an invalid profile or a malformed bundle", () => {
    expect(() => parseProfileBundle({ version: "v1", count: 2, profiles: [profile()] })).toThrow();
    expect(() => parseProfileBundle({ version: "v1", count: 1, profiles: [{ id: "x" }] })).toThrow();
    expect(() => parseProfileBundle({ version: "v1", count: 2, profiles: [profile(), profile()] })).toThrow();
    expect(() => parseProfileBundle([])).toThrow();
    expect(() => parseProfileBundle(null)).toThrow();
  });
});
