import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import mn from "./locales/mn.json";
import { DEFAULT_LANGUAGE, pickLanguage, type Language } from "./languages";

export const resources = { mn: { translation: mn }, en: { translation: en } } as const;

/** Device language unless the user picked one in settings. */
export function initI18n(preferred?: Language): typeof i18n {
  const lng = preferred ?? pickLanguage(getLocales().map((l) => l.languageCode ?? ""));
  if (!i18n.isInitialized) {
    void i18n.use(initReactI18next).init({
      resources,
      lng,
      fallbackLng: DEFAULT_LANGUAGE,
      interpolation: { escapeValue: false },
      returnNull: false,
    });
  } else if (i18n.language !== lng) {
    void i18n.changeLanguage(lng);
  }
  return i18n;
}

export { i18n };
