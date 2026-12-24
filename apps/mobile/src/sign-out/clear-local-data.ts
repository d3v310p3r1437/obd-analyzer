// Whether sign-out always removes the saved garage, reports and service notes from this device. The phone
// keeps them unless the user ticks "also remove from this phone" (owner decision 2026-12); the web build
// (./clear-local-data.web.ts) always removes them.
export const CLEAR_LOCAL_DATA_ON_SIGN_OUT = false;
