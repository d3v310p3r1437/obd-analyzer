import { describe, expect, it } from "vitest";
import { pidName, pidUnit, seriesLabel } from "../src/engineering/pid-info";

describe("pid info", () => {
  it("knows the units of standard PIDs (recordings store values without units)", () => {
    expect(pidUnit(0x0c, "value")).toBe("rpm");
    expect(pidUnit(0x0d, "value")).toBe("km/h");
    expect(pidUnit(0x0c, "nope")).toBe("");
    expect(pidUnit(0xff, "value")).toBe("");
  });

  it("names PIDs in the user's language, unknown ones by hex id", () => {
    expect(pidName(0x0c, "mn")).toMatch(/[А-Яа-яӨөҮү]/);
    expect(pidName(0x0c, "en")).toMatch(/[A-Za-z]/);
    expect(pidName(0xfe, "en")).toBe("PID FE");
    expect(seriesLabel("7E8:254:value", "en")).toBe("PID FE (7E8)");
    expect(seriesLabel("7E9:254:voltage", "en")).toBe("PID FE · voltage (7E9)");
  });
});
