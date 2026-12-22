import { describe, expect, it } from "vitest";
import { insetsFromPadding } from "../src/platform/safe-area-values";

describe("web safe-area insets", () => {
  it("reads the probe's computed padding as whole pixels", () => {
    expect(
      insetsFromPadding({
        paddingTop: "47px",
        paddingRight: "0px",
        paddingBottom: "34.4px",
        paddingLeft: "0px",
      }),
    ).toEqual({ top: 47, right: 0, bottom: 34, left: 0 });
  });

  it("gives zero where the browser has no safe areas or computes nothing", () => {
    expect(insetsFromPadding({ paddingTop: "", paddingBottom: "auto" })).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
    expect(insetsFromPadding({ paddingTop: "-3px" }).top).toBe(0);
  });
});
