import { describe, expect, it } from "vitest";
import { cleanUserText, normalizeText, scrubPersonalData, tokenize } from "../src/text.js";

describe("text helpers", () => {
  it("normalises case and whitespace, keeps Cyrillic", () => {
    expect(normalizeText("  Тоормос   СУЛ\n байна ")).toBe("тоормос сул байна");
    expect(tokenize("P0301: 1-р цилиндр, лаа!")).toEqual(["p0301", "1", "р", "цилиндр", "лаа"]);
  });

  it("removes VINs, e-mails and long numbers", () => {
    const out = scrubPersonalData("VIN JTDKB20U093123456, утас 9911-2233, +976 9911 2233, bat@example.mn");
    expect(out).not.toMatch(/JTDKB20U093123456|9911|bat@example/);
    expect(out).toContain("[VIN]");
    expect(out).toContain("[email]");
    expect(out).toContain("[number]");
  });

  it("keeps ordinary words and short numbers", () => {
    expect(scrubPersonalData("P0301 код 2012 онд, 210000 км")).toBe("P0301 код 2012 онд, 210000 км");
    // 17 letters with no digit is a word, not a VIN.
    expect(scrubPersonalData("ABCDEFGHJKLMNPRST")).toBe("ABCDEFGHJKLMNPRST");
  });

  it("drops control characters and trims to the limit", () => {
    expect(cleanUserText("a\u0000b\u0007c\nd", 100)).toBe("abc\nd");
    expect(cleanUserText("x".repeat(20), 5)).toBe("xxxxx");
  });
});
