import { z } from "zod";
import type { SmsKeyState, SmsKeyStateStore } from "../../ports/sms-key-state.js";
import type { SqlClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * SMS key generation and counter floor per (device, key subject) (migration `010_sms_key_state`,
 * command-protocol.md §2 `gen` and §9.2 `ctr_floor`; SECURITY-REVIEW). Rows are never deleted: a generation
 * must keep rising for the device's whole life, so a revoked kid or key is never made again. The migration
 * also lets the kid sync audit name the two new triggers and the step-up challenge the new
 * `smskey-revoke:<device>` purpose. Same text as `sql/010_sms_key_state.sql`.
 */
export const SMS_KEY_STATE_SQL = `CREATE TABLE IF NOT EXISTS sms_key_state (
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  subject text COLLATE "C" NOT NULL CHECK (subject ~ '^[A-Za-z0-9_-]{1,64}$'),
  gen bigint NOT NULL CHECK (gen BETWEEN 0 AND 4294967295),
  ctr_floor bigint NOT NULL CHECK (ctr_floor BETWEEN 0 AND 4294967295),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (device_id, subject)
);

ALTER TABLE kid_sync_audit DROP CONSTRAINT IF EXISTS kid_sync_audit_trigger_check;
ALTER TABLE kid_sync_audit ADD CONSTRAINT kid_sync_audit_trigger_check
  CHECK (trigger IN ('claim', 'unbind', 'account_deleted', 'seen', 'unknown_kid', 'ack', 'share', 'sms_key_issued',
    'sms_key_lost'));

ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|(smskey|smskey-revoke|share):[A-Za-z0-9_-]{1,64})$');
`;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const u32 = z.coerce.number().int().min(0).max(0xffff_ffff);
const row = z.object({
  device_id: z.string(),
  subject: z.string(),
  gen: u32,
  ctr_floor: u32,
  updated_at: msSchema,
});
const COLUMNS = `device_id, subject, gen, ctr_floor, ${fromTs("updated_at")}`;

function toState(raw: unknown): SmsKeyState {
  const r = row.parse(raw);
  return {
    deviceId: r.device_id,
    subject: r.subject,
    gen: r.gen,
    ctrFloor: r.ctr_floor,
    updatedAt: r.updated_at,
  };
}

export class PgSmsKeyStateStore implements SmsKeyStateStore {
  constructor(private readonly db: SqlClient) {}

  async get(deviceId: string, subject: string): Promise<SmsKeyState | null> {
    if (!ID.test(deviceId) || !ID.test(subject)) return null;
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM sms_key_state WHERE device_id = $1 AND subject = $2`,
      [deviceId, subject],
    );
    return rows[0] === undefined ? null : toState(rows[0]);
  }

  async listForDevice(deviceId: string): Promise<SmsKeyState[]> {
    if (!ID.test(deviceId)) return [];
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM sms_key_state WHERE device_id = $1 ORDER BY subject`,
      [deviceId],
    );
    return rows.map(toState);
  }

  async bumpGen(deviceId: string, subject: string, at: number): Promise<SmsKeyState> {
    // One statement: concurrent bumps each get their own generation (the CHECK stops at u32).
    const { rows } = await this.db.query(
      `INSERT INTO sms_key_state AS s (device_id, subject, gen, ctr_floor, updated_at)
       VALUES ($1, $2, 1, 0, ${toTs(3)})
       ON CONFLICT (device_id, subject) DO UPDATE SET gen = s.gen + 1, ctr_floor = 0, updated_at = EXCLUDED.updated_at
       RETURNING ${COLUMNS}`,
      [deviceId, subject, at],
    );
    return toState(rows[0]);
  }

  async noteGrant(
    deviceId: string,
    subject: string,
    gen: number,
    floor: number,
    at: number,
  ): Promise<boolean> {
    // A missing row is generation 0: it is created only for a gen-0 grant.
    const { rows } = await this.db.query(
      `INSERT INTO sms_key_state AS s (device_id, subject, gen, ctr_floor, updated_at)
       SELECT $1, $2, 0, $4, ${toTs(5)} WHERE $3::bigint = 0
       ON CONFLICT (device_id, subject) DO UPDATE SET ctr_floor = GREATEST(s.ctr_floor, EXCLUDED.ctr_floor),
         updated_at = EXCLUDED.updated_at
       WHERE s.gen = $3::bigint
       RETURNING gen`,
      [deviceId, subject, gen, floor, at],
    );
    if (rows.length === 1) return true;
    if (gen === 0) return false;
    const updated = await this.db.query(
      `UPDATE sms_key_state SET ctr_floor = GREATEST(ctr_floor, $4), updated_at = ${toTs(5)}
       WHERE device_id = $1 AND subject = $2 AND gen = $3`,
      [deviceId, subject, gen, floor, at],
    );
    return updated.rowCount === 1;
  }
}
