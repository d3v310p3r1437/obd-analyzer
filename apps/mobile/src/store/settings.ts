import { createStore, useStore } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { DEFAULT_LANGUAGE, type Language } from "../i18n/languages";
import { DEFAULT_SIM_HOST, settingsStorage } from "./settings-storage";

export type ThemePreference = "system" | "light" | "dark";

export interface SettingsState {
  language: Language;
  theme: ThemePreference;
  /** Mechanic mode: multi-graph live data, CSV export, ... (P2-09). */
  engineerMode: boolean;
  onboarded: boolean;
  /** Keep reports made on this phone in the signed-in account too (report/report-sync.ts). */
  reportSync: boolean;
  /** obdsim WebSocket address (P1-18). 10.0.2.2 = the host PC from the Android emulator. */
  simHost: string;
  simPort: number;
  setLanguage(language: Language): void;
  setSimulator(host: string, port: number): void;
  setTheme(theme: ThemePreference): void;
  setEngineerMode(on: boolean): void;
  setReportSync(on: boolean): void;
  completeOnboarding(): void;
}

const SETTINGS_KEY = "obda.settings.v1";

/**
 * `storage` = where the preferences persist (see ./settings-storage.ts); null keeps them in memory.
 * Persisted values are restored only for known fields with the expected types.
 */
export function createSettingsStore(storage: StateStorage | null = null, simHost = DEFAULT_SIM_HOST) {
  const initializer = (set: (partial: Partial<SettingsState>) => void): SettingsState => ({
    language: DEFAULT_LANGUAGE,
    theme: "system",
    engineerMode: false,
    onboarded: false,
    reportSync: true,
    simHost,
    simPort: 35080,
    setLanguage: (language) => set({ language }),
    setSimulator: (simHost, simPort) => set({ simHost, simPort }),
    setTheme: (theme) => set({ theme }),
    setEngineerMode: (engineerMode) => set({ engineerMode }),
    setReportSync: (reportSync) => set({ reportSync }),
    completeOnboarding: () => set({ onboarded: true }),
  });
  if (!storage) return createStore<SettingsState>()(initializer);
  return createStore<SettingsState>()(
    persist(initializer, {
      name: SETTINGS_KEY,
      storage: createJSONStorage(() => storage),
      partialize: (s) => ({
        language: s.language,
        theme: s.theme,
        engineerMode: s.engineerMode,
        onboarded: s.onboarded,
        reportSync: s.reportSync,
        simHost: s.simHost,
        simPort: s.simPort,
      }),
      merge: (persisted, current) => ({ ...current, ...sanitizeSettings(persisted) }),
    }),
  );
}

/** Keeps only well-formed persisted preferences (storage content is not trusted). */
export function sanitizeSettings(raw: unknown): Partial<SettingsState> {
  if (typeof raw !== "object" || raw === null) return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<SettingsState> = {};
  if (r.language === "mn" || r.language === "en") out.language = r.language;
  if (r.theme === "system" || r.theme === "light" || r.theme === "dark") out.theme = r.theme;
  if (typeof r.engineerMode === "boolean") out.engineerMode = r.engineerMode;
  if (typeof r.onboarded === "boolean") out.onboarded = r.onboarded;
  if (typeof r.reportSync === "boolean") out.reportSync = r.reportSync;
  if (typeof r.simHost === "string" && /^[A-Za-z0-9.:[\]-]{1,253}$/.test(r.simHost)) out.simHost = r.simHost;
  if (typeof r.simPort === "number" && Number.isInteger(r.simPort) && r.simPort > 0 && r.simPort < 65536)
    out.simPort = r.simPort;
  return out;
}

export const settingsStore = createSettingsStore(settingsStorage);

/** True when preferences were restored from storage (then the saved language wins over the device's). */
export function hasSavedSettings(storage: StateStorage | null = settingsStorage): boolean {
  return typeof storage?.getItem(SETTINGS_KEY) === "string";
}

export function useSettings<T>(selector: (s: SettingsState) => T): T {
  return useStore(settingsStore, selector);
}
