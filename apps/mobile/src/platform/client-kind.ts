// Which client this build is: the phone app. The web/PWA build (./client-kind.web.ts) says "web".
//
// The server marks a session signed in by the web build as a web session and refuses UNLOCK, ENGINE_START,
// ENGINE_STOP and the SMS key to it (a browser keeps its tokens and step-up key in sessionStorage, and its
// WebAuthn check runs only in the browser). The app hides those buttons in the web build so nobody is offered
// what the server will refuse. SECURITY-REVIEW.
export type ClientKind = "app" | "web";

export const CLIENT_KIND: ClientKind = "app";
