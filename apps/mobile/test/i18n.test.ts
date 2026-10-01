import { describe, expect, it } from "vitest";
import en from "../src/i18n/locales/en.json";
import mn from "../src/i18n/locales/mn.json";
import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES, pickLanguage } from "../src/i18n/languages";

function keys(obj: object, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === "object" && v !== null ? keys(v as object, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

describe("translations", () => {
  it("mn and en have exactly the same keys", () => {
    expect(keys(en).sort()).toEqual(keys(mn).sort());
  });

  it("no empty strings", () => {
    for (const [lang, res] of [
      ["mn", mn],
      ["en", en],
    ] as const) {
      for (const k of keys(res)) {
        const value = k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown>)[p], res);
        expect(value, `${lang}:${k}`).not.toBe("");
      }
    }
  });

  it("Mongolian texts are actually Mongolian (Cyrillic)", () => {
    expect(mn.tabs.garage).toMatch(/[А-Яа-яӨөҮү]/);
    expect(mn.settings.language).toMatch(/[А-Яа-яӨөҮү]/);
  });
});

describe("pickLanguage", () => {
  it("defaults to Mongolian", () => {
    expect(DEFAULT_LANGUAGE).toBe("mn");
    expect(SUPPORTED_LANGUAGES).toEqual(["mn", "en"]);
    expect(pickLanguage([])).toBe("mn");
    expect(pickLanguage(["ru", "de"])).toBe("mn");
  });

  it("uses the first supported device language", () => {
    expect(pickLanguage(["en", "mn"])).toBe("en");
    expect(pickLanguage(["fr", "mn"])).toBe("mn");
    expect(pickLanguage(["EN"])).toBe("en");
  });
});
