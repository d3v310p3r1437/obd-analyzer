// Web build of ./client-kind.ts: view and LOCK only, no UNLOCK / ENGINE_* (server-checked WebAuthn first).
import type { ClientKind } from "./client-kind";

export type { ClientKind };

export const CLIENT_KIND: ClientKind = "web";
