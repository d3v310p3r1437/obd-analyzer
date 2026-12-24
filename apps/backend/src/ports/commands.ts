import type {
  CommandCode,
  CommandEnvelope,
  CommandPayload,
  KidTableEnvelope,
  KidTablePayload,
} from "@obda/protocol";

/**
 * Ports of the remote command service (P4-01, docs/specs/command-protocol.md §4 and "Санал: REST API
 * (P4-01)"): the command records, the append-only audit log and the signer (KMS). The in-memory adapters
 * (src/adapters/memory-commands.ts) serve tests and local development; the PostgreSQL adapters
 * (src/adapters/postgres/commands.ts) DEVICE_STORE=postgres. A real KMS adapter waits for the owner
 * (docs/OWNER-ACTIONS.md).
 */

/**
 * `queued`: stored and signed, not yet handed to the broker. `sent`: published (QoS 1). `acked`: the device
 * confirmed receipt. `succeeded` / `rejected` / `failed`: the device's result (rejected = refused by a check
 * such as an interlock; failed = tried and failed). `expired`: no ack or no result before the deadline.
 */
export const COMMAND_STATUSES = [
  "queued",
  "sent",
  "acked",
  "succeeded",
  "rejected",
  "failed",
  "expired",
] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

/** Statuses the expiry job still watches. */
export const OPEN_COMMAND_STATUSES: readonly CommandStatus[] = ["queued", "sent", "acked"];

/** Result data as the API shows it (STATUS: batteryMv, locked …; LOCATE: latE7, lonE7), flat. */
export type CommandResultData = Record<string, string | number | boolean>;

export type CommandParams = CommandPayload["params"];

export interface CommandRecord {
  /** The payload's `cmd_id` (random UUID); also the REST `commandId`. */
  id: string;
  deviceId: string;
  /** Ownership period: commands of an earlier owner are never shown to a later one (deleted on unbind). */
  bindingId: string;
  userId: string;
  command: CommandCode;
  params: CommandParams;
  /** Client key, unique per (user, device): a retried POST returns this record instead of a second command. */
  idempotencyKey: string;
  status: CommandStatus;
  /** Upper-case reason code (device reject reason, `NO_ACK`, `PUBLISH_FAILED` ...); null when none. */
  reason: string | null;
  /** Device result data. Location keys only while the binding has location consent. */
  result: CommandResultData | null;
  /** Server counter in the signed payload (strictly increasing per device). */
  ctr: number;
  /** The user's key id on the device (payload `kid`). */
  kid: string;
  /** Which server key signed it (`CommandSigner.keyId`). */
  signerKeyId: string;
  createdAt: number;
  updatedAt: number;
  /** Payload `expires_at` in ms: a command not acked by then expires. */
  expiresAt: number;
  /** An acked command without a result by then expires (`NO_RESULT`). */
  resultDeadlineAt: number;
  ackedAt: number | null;
  completedAt: number | null;
  /** Starts at 1, +1 on every change. Optimistic concurrency. */
  version: number;
}

export interface CommandListQuery {
  deviceId: string;
  bindingId: string;
  /** Continue after this record (newest first: createdAt descending, then id descending). */
  before: { createdAt: number; id: string } | null;
  limit: number;
}

export interface CommandStore {
  /**
   * Inserts the record unless the user already has a command with the same idempotency key on this device;
   * then nothing is stored and the existing record is returned with `created: false`.
   */
  create(record: CommandRecord): Promise<{ created: boolean; record: CommandRecord }>;
  /** The command of this device (a reply's device id comes from its topic, so a device reaches only its own). */
  get(deviceId: string, id: string): Promise<CommandRecord | null>;
  findByIdempotencyKey(userId: string, deviceId: string, key: string): Promise<CommandRecord | null>;
  /** Stores `next` only if the stored version is still `expectedVersion`. */
  compareAndSet(next: CommandRecord, expectedVersion: number): Promise<boolean>;
  /** Newest first. */
  list(query: CommandListQuery): Promise<CommandRecord[]>;
  /**
   * Open commands past their deadline: queued/sent with expiresAt < now, acked with resultDeadlineAt < now.
   * Oldest first, at most `limit`.
   */
  listExpirable(now: number, limit: number): Promise<CommandRecord[]>;
  /**
   * Allocates the next server counter of the device: max(last + 1, floor), stored atomically. `floor` is the
   * current unix time in seconds, so the counter keeps rising even if the stored value were lost. Never
   * deleted (also not on unbind): the device rejects any counter it has seen.
   */
  nextCounter(deviceId: string, floor: number): Promise<number>;
  /**
   * The highest server counter issued for the device so far (0 = none). The kid table carries it as
   * `mqtt_ctr_floor` (command-protocol §9.2) so a device that lost its counter never takes an old command.
   */
  lastCounter(deviceId: string): Promise<number>;
  /** Removes location keys from the results of the binding (consent withdrawn). */
  clearLocation(deviceId: string, bindingId: string): Promise<void>;
  deleteBinding(deviceId: string, bindingId: string): Promise<void>;
  /** Retention: deletes commands created before the cutoff; returns how many. */
  deleteOlderThan(cutoff: number): Promise<number>;
}

/**
 * `denied`: refused before anything was signed (reason = the API error code). `created`: signed and
 * stored. `sent` / `publish_failed`: handed to the broker or not. `acked`, `completed` (device result),
 * `expired` (deadline passed).
 */
export const COMMAND_AUDIT_EVENTS = [
  "denied",
  "created",
  "sent",
  "publish_failed",
  "acked",
  "completed",
  "expired",
] as const;
export type CommandAuditEvent = (typeof COMMAND_AUDIT_EVENTS)[number];

/**
 * One line of the append-only command audit log: who asked what of which device, when, and what came of
 * it. Never a VIN, key, signature, payload or location: `hasLocation` only says that the command record
 * (`commandId`) holds one.
 */
export interface CommandAuditEntry {
  id: string;
  at: number;
  event: CommandAuditEvent;
  userId: string;
  /** The session that asked (null for device events and jobs). */
  sessionId: string | null;
  deviceId: string;
  commandId: string | null;
  command: CommandCode;
  /** Command status after the event; null for `denied`. */
  status: CommandStatus | null;
  /** Error or reason code; null when none. */
  reason: string | null;
  ctr: number | null;
  kid: string | null;
  signerKeyId: string | null;
  hasLocation: boolean;
}

/** Append-only: there is no update or delete. Retention is an owner decision (docs/OWNER-ACTIONS.md). */
export interface CommandAuditStore {
  append(entry: CommandAuditEntry): Promise<void>;
  /** Newest first, at most `limit` (operators and tests). */
  listForDevice(deviceId: string, limit: number): Promise<CommandAuditEntry[]>;
}

/**
 * Signs command payloads with the server's ECDSA P-256 key (command-protocol §4, SECURITY.md §4: the key
 * lives in a KMS/HSM and only the command service may use it). Implementations return the envelope of
 * `signCommand` of @obda/protocol: the payload as given and a signature over its canonical JSON as r || s
 * (64 bytes, base64url) with s in the low half, which `verifyCommand` accepts. The local-dev signer is
 * deterministic (RFC 6979, so it reproduces the golden vectors); a KMS adapter must convert the KMS's DER
 * signature to r || s and normalise s to the low half.
 */
export interface CommandSigner {
  /** "none", "local-dev", later a KMS adapter. */
  readonly name: string;
  /** False for development-only signers: production refuses to start with one. */
  readonly productionReady: boolean;
  /**
   * Short id of the signing key (first 16 hex digits of SHA-256 of the uncompressed public key), recorded
   * with each command. Null when no key is configured: the API answers 503 signer_not_configured.
   */
  readonly keyId: string | null;
  sign(payload: CommandPayload): Promise<CommandEnvelope>;
  /**
   * Signs a kid table (command-protocol §9, proposal) with the same key: the envelope of `signKidTable` of
   * @obda/protocol. Optional: a signer without it cannot serve KID_SYNC=on (the server refuses to start).
   */
  signKidTable?(payload: KidTablePayload): Promise<KidTableEnvelope>;
}
