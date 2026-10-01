import { createStore, useStore } from "zustand";
import { DEFAULT_LANGUAGE, type Language } from "../i18n/languages";

export type ThemePreference = "system" | "light" | "dark";

export interface SettingsState {
  language: Language;
  theme: ThemePreference;
  /** Mechanic mode: multi-graph live data, CSV export, ... (P2-09). */
  engineerMode: boolean;
  onboarded: boolean;
  setLanguage(language: Language): void;
  setTheme(theme: ThemePreference): void;
  setEngineerMode(on: boolean): void;
  completeOnboarding(): void;
}

// In-memory for now; persistence (expo-sqlite) arrives with the local database work.
export function createSettingsStore() {
  return createStore<SettingsState>()((set) => ({
    language: DEFAULT_LANGUAGE,
    theme: "system",
    engineerMode: false,
    onboarded: false,
    setLanguage: (language) => set({ language }),
    setTheme: (theme) => set({ theme }),
    setEngineerMode: (engineerMode) => set({ engineerMode }),
    completeOnboarding: () => set({ onboarded: true }),
  }));
}

export const settingsStore = createSettingsStore();

export function useSettings<T>(selector: (s: SettingsState) => T): T {
  return useStore(settingsStore, selector);
}
