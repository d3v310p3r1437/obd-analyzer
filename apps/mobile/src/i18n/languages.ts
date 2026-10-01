export const SUPPORTED_LANGUAGES = ["mn", "en"] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];

/** Mongolian is the primary language (CLAUDE.md). */
export const DEFAULT_LANGUAGE: Language = "mn";

function isLanguage(value: string): value is Language {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

/** First supported language among the device's preferred language codes, else Mongolian. */
export function pickLanguage(deviceLanguageCodes: readonly string[]): Language {
  for (const code of deviceLanguageCodes) {
    const lower = code.toLowerCase();
    if (isLanguage(lower)) return lower;
  }
  return DEFAULT_LANGUAGE;
}
