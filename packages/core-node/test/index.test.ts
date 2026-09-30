import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@obda/core-node", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@obda/core-node");
  });
});
