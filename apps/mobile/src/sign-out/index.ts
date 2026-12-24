// App wiring of sign-out (./sign-out.ts).
import { sessionStore } from "../auth";
import { garageSync } from "../garage-sync";
import { reportHistory, reportSync } from "../report";
import { serviceNotes } from "../service-notes";
import { accountDataMarker } from "./account-marker";
import { CLEAR_LOCAL_DATA_ON_SIGN_OUT } from "./clear-local-data";
import { createSignOut } from "./sign-out";

export type { LocalData } from "./sign-out";

export const signOut = createSignOut({
  session: sessionStore,
  clearLocalData: CLEAR_LOCAL_DATA_ON_SIGN_OUT,
  marker: accountDataMarker,
  localData: [
    { wipe: () => serviceNotes.getState().wipe(), unsynced: () => serviceNotes.getState().pendingIds.length },
    { wipe: () => reportSync.getState().wipe(), unsynced: () => reportSync.getState().pending },
    { wipe: () => reportHistory.getState().wipe(), unsynced: () => 0 },
    { wipe: () => garageSync.getState().wipe(), unsynced: () => garageSync.getState().pendingIds.length },
  ],
});

// Web: the data goes whenever the session does, not only at the sign-out button.
signOut.watchSession();
