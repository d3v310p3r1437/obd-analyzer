import type { KidTableEntry } from "@obda/protocol";

/**
 * Ports of the kid table sync (docs/specs/command-protocol.md §9, proposal): per device, the table last built
 * and signed for it and what the device confirmed, and an append-only audit log. Adapters: in memory
 * (src/adapters/memory-kid-sync.ts, development and tests) and PostgreSQL (src/adapters/postgres/kid-sync.ts,
 * DEVICE_STORE=postgres; production refuses KID_SYNC=on without it).
 */

export interface KidSyncState {
  deviceId: string;
  /** `table_ver` of `entries`: strictly increasing per device, never reused for other content. */
  version: number;
  /** The table as signed (active entries first, then revoked ones, newest first). */
  entries: KidTableEntry[];
  /** Highest `cur_ver` the device reported; a value ≥ `version` forces a new version above it. */
  deviceVersion: number;
  /** Last version the device confirmed (APPLIED / CURRENT / STALE with cur_ver = version); 0 = none. */
  ackedVersion: number;
  /** When `version` was last published (epoch ms); null = not yet. */
  sentAt: number | null;
  /** Publications of `version` (the first send and resends). */
  sendCount: number;
  /** Status (and reason) of the device's last ack for `version`, e.g. "APPLIED" or "REJECTED:EXPIRED". */
  lastAck: string | null;
  updatedAt: number;
  /** Starts at 1, +1 on every change. Optimistic concurrency. */
  rev: number;
}

export interface KidSyncStore {
  get(deviceId: string): Promise<KidSyncState | null>;
  /**
   * Stores `next` if the stored state's `rev` is still `expectedRev` (null: only if there is none yet).
   * Never deleted: the version must keep rising for the device's whole life (also across owners).
   */
  compareAndSet(next: KidSyncState, expectedRev: number | null): Promise<boolean>;
}

/**
 * `sent`: a table version published (first time or resend). `publish_failed`: the broker did not take it.
 * `acked`: the device confirmed the version. `rejected`: the device refused it (reason = its code).
 * `resync`: the device holds a newer version than the server knows (server state lost): a higher one follows.
 * `too_large`: the active entries alone do not fit in one message; nothing was sent.
 */
export const KID_SYNC_AUDIT_EVENTS = [
  "sent",
  "publish_failed",
  "acked",
  "rejected",
  "resync",
  "too_large",
] as const;
export type KidSyncAuditEvent = (typeof KID_SYNC_AUDIT_EVENTS)[number];

/** What made the server look at a device's table. */
export const KID_SYNC_TRIGGERS = [
  "claim",
  "unbind",
  "account_deleted",
  "seen",
  "unknown_kid",
  "ack",
  "share",
  "sms_key_issued",
  "sms_key_lost",
] as const;
export type KidSyncTrigger = (typeof KID_SYNC_TRIGGERS)[number];

/**
 * One line of the append-only kid sync audit log. Never a user id, phone number, kid, signature or payload:
 * the table is described by its version and entry counts only.
 */
export interface KidSyncAuditEntry {
  id: string;
  at: number;
  event: KidSyncAuditEvent;
  deviceId: string;
  tableVersion: number;
  activeKids: number;
  revokedKids: number;
  trigger: KidSyncTrigger;
  /** Device reject reason or our own; null when none. */
  reason: string | null;
  /** Which server key signed it (`CommandSigner.keyId`); null when nothing was signed. */
  signerKeyId: string | null;
}

export interface KidSyncAuditStore {
  append(entry: KidSyncAuditEntry): Promise<void>;
  /** Newest first, at most `limit` (operators and tests). */
  listForDevice(deviceId: string, limit: number): Promise<KidSyncAuditEntry[]>;
}
