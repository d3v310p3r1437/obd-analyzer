import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@obda/vehicle-profiles", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@obda/vehicle-profiles");
  });
});
