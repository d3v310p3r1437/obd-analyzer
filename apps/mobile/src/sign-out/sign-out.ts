// Signing out, and what it removes from this device besides the session (./index.ts wires it).
//
// On the web the saved garage, reports (which can hold full VINs) and service notes stay in the browser's
// localStorage, where the next person on a shared computer could read them. So the web build removes them
// at sign-out; the account keeps its synced copy on the server and the next sign-in pulls it back. Changes
// not synced yet are lost, which the sign-out question says. The phone keeps them for now (an open decision
// in docs/OWNER-ACTIONS.md).

import type { StoreApi } from "zustand";
import type { SessionState } from "../auth/session-store";

/** Something kept on this device that sign-out can remove. */
export interface LocalData {
  wipe(): Promise<void>;
  /** Changes made here that are not in the account yet (lost by the wipe). */
  unsynced(): number;
}

export interface SignOutDeps {
  session: StoreApi<Pick<SessionState, "status" | "signOut">>;
  /** Whether sign-out removes the local data (true in the web build). */
  clearLocalData: boolean;
  /**
   * Removed in this order. Put data that refers to other data first (service notes and reports before the
   * garage), so removing the garage finds nothing left to remove with it.
   */
  localData: readonly LocalData[];
}

export function createSignOut(deps: SignOutDeps) {
  return {
    clearsLocalData: deps.clearLocalData,

    /** Changes that sign-out would lose (0 when it keeps the local data). */
    unsyncedCount(): number {
      if (!deps.clearLocalData) return 0;
      return deps.localData.reduce((sum, d) => sum + d.unsynced(), 0);
    },

    async signOut(): Promise<void> {
      await deps.session.getState().signOut();
      // Only once signed out: a sync that ran while signed in would send the removal to the account.
      if (!deps.clearLocalData || deps.session.getState().status !== "signed_out") return;
      for (const d of deps.localData) {
        try {
          await d.wipe();
        } catch {
          // Keep going: the rest is still removed.
        }
      }
    },
  };
}
