// Web build of ./settings-storage.ts: preferences (language, theme, onboarding done, engineer mode,
// simulator address) in localStorage. Nothing secret is stored here.
import type { StateStorage } from "zustand/middleware";

function local(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const settingsStorage: StateStorage | null = local()
  ? {
      getItem: (k) => local()?.getItem(k) ?? null,
      setItem: (k, v) => local()?.setItem(k, v),
      removeItem: (k) => local()?.removeItem(k),
    }
  : null;

/** In a browser the simulator normally runs on the same computer. */
export const DEFAULT_SIM_HOST = "localhost";
