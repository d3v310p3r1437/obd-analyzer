// Signing out, and what it removes from this device besides the session (./index.ts wires it).
//
// On the web the saved garage, reports (which can hold full VINs) and service notes stay in the browser's
// localStorage, where the next person on a shared computer could read them. So the web build removes them
// at sign-out, and also whenever the app finds the session gone without a sign-out: the server ended it
// (refresh refused, revoked, expired) or the app starts with no valid session after data from an account was
// saved here (`watchSession`). The account keeps its synced copy on the server and the next sign-in pulls it
// back. Changes not synced yet are lost, which the sign-out question says.
// The phone keeps them by default (owner decision 2026-12); the sign-out screen offers "also remove from
// this phone" (`signOut({ removeLocalData: true })`).

import type { StoreApi } from "zustand";
import type { SessionState } from "../auth/session-store";

/** Remembers that local data came from a signed-in account (web only; see ./account-marker.web.ts). */
export interface AccountDataMarker {
  get(): boolean;
  set(value: boolean): void;
}

/** Something kept on this device that sign-out can remove. */
export interface LocalData {
  wipe(): Promise<void>;
  /** Changes made here that are not in the account yet (lost by the wipe). */
  unsynced(): number;
}

export interface SignOutDeps {
  session: StoreApi<Pick<SessionState, "status" | "signOut">>;
  /** Whether sign-out always removes the local data (true in the web build). */
  clearLocalData: boolean;
  /** Web: set while signed in, so a later start without a valid session knows to remove the data. */
  marker?: AccountDataMarker | null;
  /**
   * Removed in this order. Put data that refers to other data first (service notes and reports before the
   * garage), so removing the garage finds nothing left to remove with it.
   */
  localData: readonly LocalData[];
}

export function createSignOut(deps: SignOutDeps) {
  const wipe = async () => {
    for (const d of deps.localData) {
      try {
        await d.wipe();
      } catch {
        // Keep going: the rest is still removed.
      }
    }
    deps.marker?.set(false);
  };

  return {
    clearsLocalData: deps.clearLocalData,

    /** Changes that sign-out would lose (`removeLocalData`: the phone's "also remove from this phone"). */
    unsyncedCount(options: { removeLocalData?: boolean } = {}): number {
      if (!deps.clearLocalData && options.removeLocalData !== true) return 0;
      return deps.localData.reduce((sum, d) => sum + d.unsynced(), 0);
    },

    /**
     * Signs out. The web build always removes the local data; the phone only with `removeLocalData` (the
     * "also remove from this phone" box, off by default).
     */
    async signOut(options: { removeLocalData?: boolean } = {}): Promise<void> {
      await deps.session.getState().signOut();
      // Only once signed out: a sync that ran while signed in would send the removal to the account.
      if (!deps.clearLocalData && options.removeLocalData !== true) return;
      if (deps.session.getState().status !== "signed_out") return;
      await wipe();
    },

    /**
     * Web: removes the local data whenever the app is signed out without the user's sign-out: the server
     * ended the session (refresh refused, revoked, expired), or the app starts with no valid session while
     * data from an account is saved here. Returns the unsubscribe function. Does nothing on the phone.
     */
    watchSession(): () => void {
      if (!deps.clearLocalData) return () => undefined;
      const marker = deps.marker ?? null;
      const check = (status: SessionState["status"], prev: SessionState["status"] | null) => {
        if (status === "signed_in") {
          marker?.set(true);
          return;
        }
        if (status !== "signed_out") return;
        const ended = prev === "signed_in";
        const leftOver = (prev === null || prev === "loading") && marker?.get() === true;
        if (ended || leftOver) void wipe();
      };
      check(deps.session.getState().status, null);
      return deps.session.subscribe((s, prev) => {
        if (s.status !== prev.status) check(s.status, prev.status);
      });
    },
  };
}
