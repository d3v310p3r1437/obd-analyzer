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

  const values = (res: object) =>
    keys(res).map(
      (k) => [k, k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown>)[p], res)] as const,
    );
  const base = (k: string) => k.replace(/_(zero|one|two|few|many|other)$/, "");
  const placeholders = (v: unknown) =>
    new Set(
      String(v)
        .match(/\{\{\s*\w+\s*\}\}/g)
        ?.map((p) => p.replace(/\s/g, "")),
    );

  it("no Mongolian word mixes Latin and Cyrillic letters (look-alike letters such as a/а, o/о, c/с)", () => {
    for (const [k, v] of values(mn)) {
      const mixed = String(v)
        .match(/[A-Za-zА-Яа-яЁёӨөҮү]+/g)
        ?.filter((w) => /[A-Za-z]/.test(w) && /[А-Яа-яЁёӨөҮү]/.test(w));
      expect(mixed ?? [], `mn:${k}`).toEqual([]);
    }
  });

  it("both languages use the same placeholders", () => {
    const enByBase = new Map<string, Set<string>>();
    for (const [k, v] of values(en)) {
      const set = enByBase.get(base(k)) ?? new Set<string>();
      for (const p of placeholders(v)) set.add(p);
      enByBase.set(base(k), set);
    }
    const mnByBase = new Map<string, Set<string>>();
    for (const [k, v] of values(mn)) {
      const set = mnByBase.get(base(k)) ?? new Set<string>();
      for (const p of placeholders(v)) set.add(p);
      mnByBase.set(base(k), set);
    }
    for (const [k, set] of mnByBase) expect([...set].sort(), k).toEqual([...(enByBase.get(k) ?? [])].sort());
  });

  it("no stray spaces, and the app is called by its own name", () => {
    for (const [lang, res, name] of [
      ["mn", mn, "OBD Туслах"],
      ["en", en, "OBD Assistant"],
    ] as const) {
      expect(res.app.name).toBe(name);
      for (const [k, v] of values(res)) {
        const s = String(v);
        expect(s, `${lang}:${k}`).toBe(s.trim());
        expect(s.includes("  "), `${lang}:${k}`).toBe(false);
        expect(s.includes("Analyzer"), `${lang}:${k}`).toBe(false);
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
