import { kidTableEntrySchema } from "@obda/protocol";
import { z } from "zod";
import {
  KID_SYNC_AUDIT_EVENTS,
  KID_SYNC_TRIGGERS,
  type KidSyncAuditEntry,
  type KidSyncAuditStore,
  type KidSyncState,
  type KidSyncStore,
} from "../../ports/kid-sync.js";
import type { SqlClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * Kid table sync (migration `009_kid_sync`, command-protocol.md §9 proposal): per device the table last
 * signed for it and what the device confirmed, and the append-only audit log. The state row is never
 * deleted: `table_ver` must keep rising for the device's whole life, across owners. The table holds key
 * ids, roles and user ids only; a CHECK refuses an `sms_to` phone number (the server never sends one).
 * Triggers refuse UPDATE, DELETE and TRUNCATE on the audit log, like `command_audit`; its retention is the
 * owner's decision together with the command audit. Same text as `sql/009_kid_sync.sql`.
 */
export const KID_SYNC_SQL = `CREATE TABLE IF NOT EXISTS kid_sync_state (
  device_id text COLLATE "C" PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 4294967295),
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) <= 8
    AND NOT jsonb_path_exists(entries, '$[*].sms_to')),
  device_version bigint NOT NULL CHECK (device_version BETWEEN 0 AND 4294967295),
  acked_version bigint NOT NULL CHECK (acked_version BETWEEN 0 AND 4294967295),
  sent_at timestamptz,
  send_count integer NOT NULL CHECK (send_count >= 0),
  last_ack text CHECK (char_length(last_ack) <= 64),
  updated_at timestamptz NOT NULL,
  rev integer NOT NULL CHECK (rev >= 1)
);

CREATE TABLE IF NOT EXISTS kid_sync_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN ('sent', 'publish_failed', 'acked', 'rejected', 'resync', 'too_large')),
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  table_version bigint NOT NULL CHECK (table_version BETWEEN 0 AND 4294967295),
  active_kids integer NOT NULL CHECK (active_kids >= 0),
  revoked_kids integer NOT NULL CHECK (revoked_kids >= 0),
  trigger text NOT NULL CHECK (trigger IN ('claim', 'unbind', 'account_deleted', 'seen', 'unknown_kid', 'ack',
    'share')),
  reason text CHECK (char_length(reason) <= 64),
  signer_key_id text
);

CREATE INDEX IF NOT EXISTS kid_sync_audit_device ON kid_sync_audit (device_id, seq DESC);

CREATE OR REPLACE FUNCTION kid_sync_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'kid_sync_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER kid_sync_audit_append_only
  BEFORE UPDATE OR DELETE ON kid_sync_audit
  FOR EACH ROW EXECUTE FUNCTION kid_sync_audit_append_only();

CREATE OR REPLACE TRIGGER kid_sync_audit_no_truncate
  BEFORE TRUNCATE ON kid_sync_audit
  FOR EACH STATEMENT EXECUTE FUNCTION kid_sync_audit_append_only();
`;

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const count = z.coerce.number().int().min(0);

const stateRow = z.object({
  device_id: z.string(),
  version: count,
  entries: z.array(kidTableEntrySchema),
  device_version: count,
  acked_version: count,
  sent_at: msSchema.nullable(),
  send_count: count,
  last_ack: z.string().nullable(),
  updated_at: msSchema,
  rev: count,
});

const STATE_COLUMNS = `device_id, version, entries, device_version, acked_version, ${fromTs("sent_at")}, send_count,
  last_ack, ${fromTs("updated_at")}, rev`;

export class PgKidSyncStore implements KidSyncStore {
  constructor(private readonly db: SqlClient) {}

  async get(deviceId: string): Promise<KidSyncState | null> {
    if (!DEVICE_ID.test(deviceId)) return null;
    const { rows } = await this.db.query(`SELECT ${STATE_COLUMNS} FROM kid_sync_state WHERE device_id = $1`, [
      deviceId,
    ]);
    if (rows[0] === undefined) return null;
    const r = stateRow.parse(rows[0]);
    return {
      deviceId: r.device_id,
      version: r.version,
      entries: r.entries,
      deviceVersion: r.device_version,
      ackedVersion: r.acked_version,
      sentAt: r.sent_at,
      sendCount: r.send_count,
      lastAck: r.last_ack,
      updatedAt: r.updated_at,
      rev: r.rev,
    };
  }

  async compareAndSet(next: KidSyncState, expectedRev: number | null): Promise<boolean> {
    const values = [
      next.deviceId,
      next.version,
      JSON.stringify(next.entries),
      next.deviceVersion,
      next.ackedVersion,
      next.sentAt,
      next.sendCount,
      next.lastAck,
      next.updatedAt,
      next.rev,
    ];
    if (expectedRev === null) {
      // Only if there is no row yet: of two concurrent first writes, one wins.
      const result = await this.db.query(
        `INSERT INTO kid_sync_state (device_id, version, entries, device_version, acked_version, sent_at,
           send_count, last_ack, updated_at, rev)
         VALUES ($1, $2, $3::jsonb, $4, $5, ${toTs(6)}, $7, $8, ${toTs(9)}, $10)
         ON CONFLICT (device_id) DO NOTHING`,
        values,
      );
      return result.rowCount === 1;
    }
    const result = await this.db.query(
      `UPDATE kid_sync_state SET version = $2, entries = $3::jsonb, device_version = $4, acked_version = $5,
         sent_at = ${toTs(6)}, send_count = $7, last_ack = $8, updated_at = ${toTs(9)}, rev = $10
       WHERE device_id = $1 AND rev = $11`,
      [...values, expectedRev],
    );
    return result.rowCount === 1;
  }
}

const auditRow = z.object({
  id: z.string(),
  at: msSchema,
  event: z.enum(KID_SYNC_AUDIT_EVENTS),
  device_id: z.string(),
  table_version: count,
  active_kids: count,
  revoked_kids: count,
  trigger: z.enum(KID_SYNC_TRIGGERS),
  reason: z.string().nullable(),
  signer_key_id: z.string().nullable(),
});

/** Append-only: INSERT and SELECT, nothing else. */
export class PgKidSyncAuditStore implements KidSyncAuditStore {
  constructor(private readonly db: SqlClient) {}

  async append(e: KidSyncAuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO kid_sync_audit (id, at, event, device_id, table_version, active_kids, revoked_kids, trigger,
         reason, signer_key_id)
       VALUES ($1, ${toTs(2)}, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        e.id,
        e.at,
        e.event,
        e.deviceId,
        e.tableVersion,
        e.activeKids,
        e.revokedKids,
        e.trigger,
        e.reason,
        e.signerKeyId,
      ],
    );
  }

  async listForDevice(deviceId: string, limit: number): Promise<KidSyncAuditEntry[]> {
    if (!DEVICE_ID.test(deviceId)) return [];
    const { rows } = await this.db.query(
      `SELECT id, ${fromTs("at")}, event, device_id, table_version, active_kids, revoked_kids, trigger, reason,
         signer_key_id
       FROM kid_sync_audit WHERE device_id = $1 ORDER BY seq DESC LIMIT $2`,
      [deviceId, limit],
    );
    return rows.map((raw) => {
      const r = auditRow.parse(raw);
      return {
        id: r.id,
        at: r.at,
        event: r.event,
        deviceId: r.device_id,
        tableVersion: r.table_version,
        activeKids: r.active_kids,
        revokedKids: r.revoked_kids,
        trigger: r.trigger,
        reason: r.reason,
        signerKeyId: r.signer_key_id,
      };
    });
  }
}

export function createPgKidSyncStores(db: SqlClient): { store: PgKidSyncStore; audit: PgKidSyncAuditStore } {
  return { store: new PgKidSyncStore(db), audit: new PgKidSyncAuditStore(db) };
}
