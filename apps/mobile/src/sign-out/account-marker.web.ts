// Web build of ./account-marker.ts. The session lives in sessionStorage (gone when the tab closes) while the
// garage, reports (which can hold full VINs) and notes live in localStorage. This flag in localStorage says
// that they came from a signed-in account, so the next start without a valid session removes them
// (security review 2026-12). A browser that was never signed in keeps its local-only garage.
import type { AccountDataMarker } from "./sign-out";

const KEY = "obda.accountData.v1";

function local(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const accountDataMarker: AccountDataMarker = {
  get: () => local()?.getItem(KEY) === "1",
  set: (value) => {
    if (value) local()?.setItem(KEY, "1");
    else local()?.removeItem(KEY);
  },
};
