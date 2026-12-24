import { describe, expect, it } from "vitest";
import { createStore } from "zustand";
import { CLEAR_LOCAL_DATA_ON_SIGN_OUT as NATIVE } from "../src/sign-out/clear-local-data";
import { CLEAR_LOCAL_DATA_ON_SIGN_OUT as WEB } from "../src/sign-out/clear-local-data.web";
import { type AccountDataMarker, type LocalData, createSignOut } from "../src/sign-out/sign-out";

type Status = "loading" | "signed_in" | "signed_out";

function setup(opts: {
  clearLocalData: boolean;
  staysSignedIn?: boolean;
  failing?: string;
  status?: Status;
  marker?: AccountDataMarker;
}) {
  const log: string[] = [];
  const session = createStore<{ status: Status; signOut(): Promise<void> }>()((set) => ({
    status: opts.status ?? "signed_in",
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
    ...(opts.marker ? { marker: opts.marker } : {}),
  });
  return { signOut, log, session };
}

function memoryMarker(initial = false): AccountDataMarker & { value: boolean } {
  const m = {
    value: initial,
    get: () => m.value,
    set: (v: boolean) => {
      m.value = v;
    },
  };
  return m;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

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

  it("the phone removes its data only when the user ticks the box", async () => {
    const phone = setup({ clearLocalData: false });
    expect(phone.signOut.unsyncedCount({ removeLocalData: true })).toBe(6);
    await phone.signOut.signOut({ removeLocalData: true });
    expect(phone.log).toEqual(["signOut", "notes:signed_out", "reports:signed_out", "garage:signed_out"]);
  });

  it("web: removes the data when the server ends the session (refresh refused, revoked, expired)", async () => {
    const marker = memoryMarker();
    const t = setup({ clearLocalData: true, marker });
    const stop = t.signOut.watchSession();
    expect(marker.value).toBe(true); // signed in: the data belongs to an account
    t.session.setState({ status: "signed_out" });
    await settle();
    expect(t.log).toEqual(["notes:signed_out", "reports:signed_out", "garage:signed_out"]);
    expect(marker.value).toBe(false);
    stop();
  });

  it("web: a start without a valid session removes data an account left; a never-signed-in browser keeps its own", async () => {
    const left = setup({ clearLocalData: true, status: "loading", marker: memoryMarker(true) });
    left.signOut.watchSession();
    left.session.setState({ status: "signed_out" });
    await settle();
    expect(left.log).toHaveLength(3);

    const guest = setup({ clearLocalData: true, status: "loading", marker: memoryMarker(false) });
    guest.signOut.watchSession();
    guest.session.setState({ status: "signed_out" });
    await settle();
    expect(guest.log).toEqual([]);

    // Already signed out when watching starts (the tab was closed: no session in sessionStorage).
    const closed = setup({ clearLocalData: true, status: "signed_out", marker: memoryMarker(true) });
    closed.signOut.watchSession();
    await settle();
    expect(closed.log).toHaveLength(3);
  });

  it("the phone never removes data by itself", async () => {
    const phone = setup({ clearLocalData: false, marker: memoryMarker(true) });
    phone.signOut.watchSession();
    phone.session.setState({ status: "signed_out" });
    await settle();
    expect(phone.log).toEqual([]);
  });
});
