// Whether this device's saved garage, reports and notes came from a signed-in account (see ./sign-out.ts
// `watchSession`). The phone keeps them across sessions by default, so nothing is remembered here.
import type { AccountDataMarker } from "./sign-out";

export const accountDataMarker: AccountDataMarker | null = null;
