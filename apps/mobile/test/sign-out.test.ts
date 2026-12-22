import { describe, expect, it } from "vitest";
import { createStore } from "zustand";
import { CLEAR_LOCAL_DATA_ON_SIGN_OUT as NATIVE } from "../src/sign-out/clear-local-data";
import { CLEAR_LOCAL_DATA_ON_SIGN_OUT as WEB } from "../src/sign-out/clear-local-data.web";
import { type LocalData, createSignOut } from "../src/sign-out/sign-out";

function setup(opts: { clearLocalData: boolean; staysSignedIn?: boolean; failing?: string }) {
  const log: string[] = [];
  const session = createStore<{ status: "signed_in" | "signed_out"; signOut(): Promise<void> }>()((set) => ({
    status: "signed_in",
    signOut: async () => {
      log.push("signOut");
      if (!opts.staysSignedIn) set({ status: "signed_out" });
    },
  }));
  const data = (name: string, unsynced: number): LocalData => ({
    wipe: async () => {
      // Each wipe must find the session already signed out, so no sync can send the removal.
      log.push(`${name}:${session.getState().status}`);
      if (opts.failing === name) throw new Error("storage");
    },
    unsynced: () => unsynced,
  });
  const signOut = createSignOut({
    session,
    clearLocalData: opts.clearLocalData,
    localData: [data("notes", 1), data("reports", 2), data("garage", 3)],
  });
  return { signOut, log };
}

describe("sign-out", () => {
  it("removes the browser's data after the session ends, in order, even when one part fails", async () => {
    const t = setup({ clearLocalData: true, failing: "reports" });
    expect(t.signOut.clearsLocalData).toBe(true);
    expect(t.signOut.unsyncedCount()).toBe(6);
    await t.signOut.signOut();
    expect(t.log).toEqual(["signOut", "notes:signed_out", "reports:signed_out", "garage:signed_out"]);
  });

  it("keeps the phone's data, and wipes nothing while still signed in", async () => {
    const phone = setup({ clearLocalData: false });
    expect(phone.signOut.unsyncedCount()).toBe(0);
    await phone.signOut.signOut();
    expect(phone.log).toEqual(["signOut"]);

    const stuck = setup({ clearLocalData: true, staysSignedIn: true });
    await stuck.signOut.signOut();
    expect(stuck.log).toEqual(["signOut"]);
  });

  it("clears on sign-out in the web build only", () => {
    expect(WEB).toBe(true);
    expect(NATIVE).toBe(false);
  });
});
