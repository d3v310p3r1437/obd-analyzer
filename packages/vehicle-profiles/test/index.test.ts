import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";

describe("@obda/vehicle-profiles", () => {
  it("exports its package name", () => {
    expect(pkg.PACKAGE_NAME).toBe("@obda/vehicle-profiles");
  });

  it("exports the public API from the package root", () => {
    expect(typeof pkg.vehicleProfileSchema.safeParse).toBe("function");
    for (const name of [
      "validateProfiles",
      "validateProfileFiles",
      "buildProfilesJson",
      "parseProfileBundle",
      "matchProfile",
      "decodeSignal",
      "evaluateFormula",
      "isSafeFormula",
      "canUseForWrite",
      "assertWriteEligible",
      "whitelistActions",
    ]) {
      expect(typeof (pkg as Record<string, unknown>)[name], name).toBe("function");
    }
  });
});
