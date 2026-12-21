// Where settings survive a restart. Native: not yet (in-memory until the local database work); the web
// build (./settings-storage.web.ts) keeps them in localStorage.
import type { StateStorage } from "zustand/middleware";

export const settingsStorage: StateStorage | null = null;

/** The obdsim host that reaches the developer's computer: the Android emulator's alias for it. */
export const DEFAULT_SIM_HOST = "10.0.2.2";
