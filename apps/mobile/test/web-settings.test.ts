import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import { createSettingsStore, hasSavedSettings, sanitizeSettings } from "../src/store/settings";

function memoryStorage(
  initial: Record<string, string> = {},
): StateStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      Reflect.deleteProperty(data, k);
    },
  };
}

describe("settings persistence (web)", () => {
  it("saves preferences and restores them in a new store", () => {
    const storage = memoryStorage();
    const first = createSettingsStore(storage, "localhost");
    expect(hasSavedSettings(storage)).toBe(false);
    first.getState().setLanguage("en");
    first.getState().setTheme("dark");
    first.getState().completeOnboarding();
    expect(hasSavedSettings(storage)).toBe(true);
    const second = createSettingsStore(storage, "localhost").getState();
    expect(second).toMatchObject({ language: "en", theme: "dark", onboarded: true, simHost: "localhost" });
  });

  it("ignores malformed or unknown stored values", () => {
    const storage = memoryStorage({
      "obda.settings.v1": JSON.stringify({
        state: {
          language: "fr",
          theme: "neon",
          onboarded: "yes",
          simHost: "evil host/<x>",
          simPort: 99999,
          extra: 1,
        },
        version: 0,
      }),
    });
    const s = createSettingsStore(storage, "localhost").getState();
    expect(s).toMatchObject({
      language: "mn",
      theme: "system",
      onboarded: false,
      simHost: "localhost",
      simPort: 35080,
    });
    expect("extra" in s).toBe(false);
  });

  it("sanitizes field by field", () => {
    expect(sanitizeSettings(null)).toEqual({});
    expect(sanitizeSettings({ engineerMode: true, simHost: "192.168.1.5", simPort: 35081 })).toEqual({
      engineerMode: true,
      simHost: "192.168.1.5",
      simPort: 35081,
    });
  });
});
