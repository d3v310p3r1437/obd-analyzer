import { z } from "zod";
import { SHARE_ROLES } from "../../access/roles.js";
import type {
  AccessAuditEntry,
  AccessAuditStore,
  AccessGrantRecord,
  AccessInviteRecord,
  AccessStore,
  GrantEndReason,
} from "../../ports/access.js";
import type { SqlClient, SqlTransactionalClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * Device shares (migration `006_access`, DATA_STORE=postgres; docs/specs/access-control.md): single-use
 * invites (only the keyed hash of the token), grants and their append-only audit. Invites and grants go with
 * the users they name (ON DELETE CASCADE, after the access service ended them); the audit stays. A partial
 * unique index keeps one open grant per person and ownership period. The migration also lets step-up
 * challenges carry the `share:<device>` purpose. Every value is a query parameter.
 */
export const ACCESS_SQL = `CREATE TABLE IF NOT EXISTS access_invites (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  grant_ttl_ms bigint CHECK (grant_ttl_ms > 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  CHECK (engine_allowed = false OR role = 'driver'),
  CHECK (role <> 'guest' OR grant_ttl_ms IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS access_invites_binding ON access_invites (device_id, binding_id, created_at DESC);

CREATE TABLE IF NOT EXISTS access_grants (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  grantee_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('revoked', 'left', 'expired', 'owner_changed', 'account_deleted')),
  invite_id uuid NOT NULL,
  CHECK (num_nulls(ended_at, end_reason) IN (0, 2)),
  CHECK (engine_allowed = false OR role = 'driver'),
  CHECK (role <> 'guest' OR expires_at IS NOT NULL),
  CHECK (grantee_user_id <> owner_user_id)
);

CREATE INDEX IF NOT EXISTS access_grants_binding ON access_grants (device_id, binding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS access_grants_grantee ON access_grants (grantee_user_id, created_at DESC)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS access_grants_expiry ON access_grants (expires_at)
  WHERE ended_at IS NULL AND expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS access_grants_one_open ON access_grants (binding_id, grantee_user_id)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS access_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN ('invite_created', 'invite_cancelled', 'invite_accepted', 'grant_revoked',
    'grant_left', 'grant_expired', 'grant_ended')),
  actor_user_id uuid,
  session_id uuid,
  device_id text COLLATE "C" NOT NULL,
  binding_id uuid NOT NULL,
  invite_id uuid,
  grant_id uuid,
  grantee_user_id uuid,
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  expires_at timestamptz,
  reason text
);

CREATE INDEX IF NOT EXISTS access_audit_device ON access_audit (device_id, seq DESC);

CREATE OR REPLACE FUNCTION access_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'access_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER access_audit_append_only
  BEFORE UPDATE OR DELETE ON access_audit
  FOR EACH ROW EXECUTE FUNCTION access_audit_append_only();

CREATE OR REPLACE TRIGGER access_audit_no_truncate
  BEFORE TRUNCATE ON access_audit
  FOR EACH STATEMENT EXECUTE FUNCTION access_audit_append_only();

ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|(smskey|share):[A-Za-z0-9_-]{1,64})$');
`;

/**
 * Sharing policy of the 2026-12 security review, area 4 (migration `012_sharing_policy`): a per-share
 * "may see the position" switch (role default: drivers on, viewers and guests off; existing rows get it),
 * the owner's approval of who joined through an engine-enabled invite (`approved_at`, null = waiting; existing
 * shares count as approved), the new audit events, the organization ownership transfer event and the new
 * step-up purposes (`share:<device>:approve|locate:<grant>`, `org:<org>:transfer`, every earlier purpose kept).
 * Same text as `sql/012_sharing_policy.sql`.
 */
export const SHARING_POLICY_SQL = `ALTER TABLE access_invites ADD COLUMN IF NOT EXISTS location_allowed boolean;
UPDATE access_invites SET location_allowed = (role = 'driver') WHERE location_allowed IS NULL;
ALTER TABLE access_invites ALTER COLUMN location_allowed SET NOT NULL;

ALTER TABLE access_grants ADD COLUMN IF NOT EXISTS location_allowed boolean;
UPDATE access_grants SET location_allowed = (role = 'driver') WHERE location_allowed IS NULL;
ALTER TABLE access_grants ALTER COLUMN location_allowed SET NOT NULL;

ALTER TABLE access_grants ADD COLUMN IF NOT EXISTS approved_at timestamptz;
UPDATE access_grants SET approved_at = created_at WHERE approved_at IS NULL;
ALTER TABLE access_grants DROP CONSTRAINT IF EXISTS access_grants_approval_check;
ALTER TABLE access_grants ADD CONSTRAINT access_grants_approval_check
  CHECK (approved_at IS NOT NULL OR engine_allowed);

ALTER TABLE access_audit DROP CONSTRAINT IF EXISTS access_audit_event_check;
ALTER TABLE access_audit ADD CONSTRAINT access_audit_event_check
  CHECK (event IN ('invite_created', 'invite_cancelled', 'invite_accepted', 'grant_revoked', 'grant_left',
    'grant_expired', 'grant_ended', 'grant_approved', 'grant_location_changed'));

ALTER TABLE organization_audit DROP CONSTRAINT IF EXISTS organization_audit_event_check;
ALTER TABLE organization_audit ADD CONSTRAINT organization_audit_event_check CHECK (event IN (
  'org_created', 'org_closed', 'member_invited', 'member_invite_cancelled', 'member_joined',
  'member_updated', 'member_removed', 'member_left', 'member_ended', 'group_created', 'group_deleted',
  'device_added', 'device_moved', 'device_removed', 'device_ended', 'engine_changed',
  'service_token_created', 'service_token_cancelled', 'service_started', 'service_ended',
  'service_expired', 'ownership_transferred'));

DELETE FROM step_up_challenges WHERE purpose !~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64}|approve:[A-Za-z0-9_-]{1,64}|locate:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:(invite|transfer)|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$';
ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64}|approve:[A-Za-z0-9_-]{1,64}|locate:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:(invite|transfer)|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$');
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string) => UUID.test(s);
const msOrNull = msSchema.nullable();
const role = z.enum(SHARE_ROLES);

const inviteRow = z.object({
  id: z.string(),
  device_id: z.string(),
  binding_id: z.string(),
  owner_user_id: z.string(),
  token_hash: z.string(),
  role,
  engine_allowed: z.boolean(),
  label: z.string().nullable(),
  grant_ttl_ms: msOrNull,
  created_at: msSchema,
  expires_at: msSchema,
  accepted_at: msOrNull,
  accepted_by: z.string().nullable(),
  cancelled_at: msOrNull,
  location_allowed: z.boolean(),
});

const grantRow = z.object({
  id: z.string(),
  device_id: z.string(),
  binding_id: z.string(),
  owner_user_id: z.string(),
  grantee_user_id: z.string(),
  role,
  engine_allowed: z.boolean(),
  label: z.string().nullable(),
  created_at: msSchema,
  expires_at: msOrNull,
  ended_at: msOrNull,
  end_reason: z.enum(["revoked", "left", "expired", "owner_changed", "account_deleted"]).nullable(),
  invite_id: z.string(),
  location_allowed: z.boolean(),
  approved_at: msOrNull,
});

const auditRow = z.object({
  id: z.string(),
  at: msSchema,
  event: z.enum([
    "invite_created",
    "invite_cancelled",
    "invite_accepted",
    "grant_revoked",
    "grant_left",
    "grant_expired",
    "grant_ended",
    "grant_approved",
    "grant_location_changed",
  ]),
  actor_user_id: z.string().nullable(),
  session_id: z.string().nullable(),
  device_id: z.string(),
  binding_id: z.string(),
  invite_id: z.string().nullable(),
  grant_id: z.string().nullable(),
  grantee_user_id: z.string().nullable(),
  role,
  engine_allowed: z.boolean(),
  expires_at: msOrNull,
  reason: z.string().nullable(),
});

function toInvite(row: unknown): AccessInviteRecord {
  const r = inviteRow.parse(row);
  return {
    id: r.id,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    ownerUserId: r.owner_user_id,
    tokenHash: r.token_hash,
    role: r.role,
    engineAllowed: r.engine_allowed,
    label: r.label,
    grantTtlMs: r.grant_ttl_ms,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at,
    acceptedBy: r.accepted_by,
    cancelledAt: r.cancelled_at,
    locationAllowed: r.location_allowed,
  };
}

function toGrant(row: unknown): AccessGrantRecord {
  const r = grantRow.parse(row);
  return {
    id: r.id,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    ownerUserId: r.owner_user_id,
    granteeUserId: r.grantee_user_id,
    role: r.role,
    engineAllowed: r.engine_allowed,
    label: r.label,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    endedAt: r.ended_at,
    endReason: r.end_reason,
    inviteId: r.invite_id,
    locationAllowed: r.location_allowed,
    approvedAt: r.approved_at,
  };
}

const INVITE_SELECT = `SELECT id, device_id, binding_id, owner_user_id, token_hash, role, engine_allowed, label,
  grant_ttl_ms, ${fromTs("created_at")}, ${fromTs("expires_at")}, ${fromTs("accepted_at")}, accepted_by,
  ${fromTs("cancelled_at")}, location_allowed FROM access_invites`;

const GRANT_SELECT = `SELECT id, device_id, binding_id, owner_user_id, grantee_user_id, role, engine_allowed, label,
  ${fromTs("created_at")}, ${fromTs("expires_at")}, ${fromTs("ended_at")}, end_reason, invite_id, location_allowed,
  ${fromTs("approved_at")} FROM access_grants`;

/** Thrown inside the accept transaction to roll it back. */
class AcceptRefused extends Error {}

/**
 * Serialises share changes of one car for the rest of the transaction (count and insert as one step): a
 * transaction-scoped advisory lock on the device id, so no device row is needed.
 */
export async function lockDevice(tx: SqlClient, deviceId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`obda-access:${deviceId}`]);
}

const countRow = z.object({ open: z.coerce.number().int().nonnegative() });
const countOf = (row: unknown): number => countRow.parse(row).open;

const isUniqueViolation = (err: unknown) =>
  typeof err === "object" && err !== null && "code" in err && (err as { code: unknown }).code === "23505";

export class PgAccessStore implements AccessStore {
  constructor(private readonly db: SqlTransactionalClient) {}

  async putInvite(i: AccessInviteRecord, maxOpen?: number): Promise<boolean> {
    const insert = async (db: SqlClient) =>
      db.query(
        `INSERT INTO access_invites (id, device_id, binding_id, owner_user_id, token_hash, role, engine_allowed, label,
           grant_ttl_ms, created_at, expires_at, accepted_at, accepted_by, cancelled_at, location_allowed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${toTs(10)}, ${toTs(11)},
           CASE WHEN $12::bigint IS NULL THEN NULL ELSE ${toTs(12)} END, $13,
           CASE WHEN $14::bigint IS NULL THEN NULL ELSE ${toTs(14)} END, $15)`,
        [
          i.id,
          i.deviceId,
          i.bindingId,
          i.ownerUserId,
          i.tokenHash,
          i.role,
          i.engineAllowed,
          i.label,
          i.grantTtlMs,
          i.createdAt,
          i.expiresAt,
          i.acceptedAt,
          i.acceptedBy,
          i.cancelledAt,
          i.locationAllowed,
        ],
      );
    if (maxOpen === undefined) {
      await insert(this.db);
      return true;
    }
    return this.db.transaction(async (tx) => {
      await lockDevice(tx, i.deviceId);
      const { rows } = await tx.query(
        `SELECT (SELECT count(*) FROM access_grants WHERE device_id = $1 AND binding_id = $2 AND ended_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ${toTs(3)}))
              + (SELECT count(*) FROM access_invites WHERE device_id = $1 AND binding_id = $2
                   AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at > ${toTs(3)}) AS open`,
        [i.deviceId, i.bindingId, i.createdAt],
      );
      if (countOf(rows[0]) >= maxOpen) return false;
      await insert(tx);
      return true;
    });
  }

  async getInvite(id: string): Promise<AccessInviteRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${INVITE_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toInvite(rows[0]);
  }

  async getInviteByTokenHash(tokenHash: string): Promise<AccessInviteRecord | null> {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) return null;
    const { rows } = await this.db.query(`${INVITE_SELECT} WHERE token_hash = $1`, [tokenHash]);
    return rows[0] === undefined ? null : toInvite(rows[0]);
  }

  async listInvites(deviceId: string, bindingId: string): Promise<AccessInviteRecord[]> {
    if (!isUuid(bindingId)) return [];
    const { rows } = await this.db.query(
      `${INVITE_SELECT} WHERE device_id = $1 AND binding_id = $2 ORDER BY created_at DESC, id DESC`,
      [deviceId, bindingId],
    );
    return rows.map(toInvite);
  }

  async accept(inviteId: string, g: AccessGrantRecord, maxOpen?: number): Promise<boolean> {
    if (!isUuid(inviteId)) return false;
    try {
      await this.db.transaction(async (tx) => {
        // One accept per car at a time: the count of open shares below and the insert are one step.
        await lockDevice(tx, g.deviceId);
        if (maxOpen !== undefined) {
          const { rows } = await tx.query(
            `SELECT count(*) AS open FROM access_grants WHERE binding_id = $1 AND ended_at IS NULL
               AND (expires_at IS NULL OR expires_at > ${toTs(2)})`,
            [g.bindingId, g.createdAt],
          );
          if (countOf(rows[0]) >= maxOpen) throw new AcceptRefused();
        }
        // The invite's end is checked here again: it may have passed since the service read it.
        const taken = await tx.query(
          `UPDATE access_invites SET accepted_at = ${toTs(2)}, accepted_by = $3
           WHERE id = $1 AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at > ${toTs(2)}`,
          [inviteId, g.createdAt, g.granteeUserId],
        );
        if ((taken.rowCount ?? 0) !== 1) throw new AcceptRefused();
        await tx.query(
          `INSERT INTO access_grants (id, device_id, binding_id, owner_user_id, grantee_user_id, role, engine_allowed,
             label, created_at, expires_at, ended_at, end_reason, invite_id, location_allowed, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${toTs(9)},
             CASE WHEN $10::bigint IS NULL THEN NULL ELSE ${toTs(10)} END, NULL, NULL, $11, $12,
             CASE WHEN $13::bigint IS NULL THEN NULL ELSE ${toTs(13)} END)`,
          [
            g.id,
            g.deviceId,
            g.bindingId,
            g.ownerUserId,
            g.granteeUserId,
            g.role,
            g.engineAllowed,
            g.label,
            g.createdAt,
            g.expiresAt,
            g.inviteId,
            g.locationAllowed,
            g.approvedAt,
          ],
        );
      });
      return true;
    } catch (err) {
      // Already accepted or cancelled, or this person already has an open share of this period.
      if (err instanceof AcceptRefused || isUniqueViolation(err)) return false;
      throw err;
    }
  }

  async cancelInvite(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE access_invites SET cancelled_at = ${toTs(2)}
       WHERE id = $1 AND accepted_at IS NULL AND cancelled_at IS NULL`,
      [id, at],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async getGrant(id: string): Promise<AccessGrantRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${GRANT_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toGrant(rows[0]);
  }

  async listGrants(deviceId: string, bindingId: string): Promise<AccessGrantRecord[]> {
    if (!isUuid(bindingId)) return [];
    const { rows } = await this.db.query(
      `${GRANT_SELECT} WHERE device_id = $1 AND binding_id = $2 ORDER BY created_at DESC, id DESC`,
      [deviceId, bindingId],
    );
    return rows.map(toGrant);
  }

  async listOpenGrantsForGrantee(userId: string): Promise<AccessGrantRecord[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(
      `${GRANT_SELECT} WHERE grantee_user_id = $1 AND ended_at IS NULL ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    return rows.map(toGrant);
  }

  async endGrant(id: string, at: number, reason: GrantEndReason): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE access_grants SET ended_at = ${toTs(2)}, end_reason = $3 WHERE id = $1 AND ended_at IS NULL`,
      [id, at, reason],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async approveGrant(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE access_grants SET approved_at = ${toTs(2)} WHERE id = $1 AND ended_at IS NULL AND approved_at IS NULL`,
      [id, at],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async setLocationAllowed(id: string, allowed: boolean): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      "UPDATE access_grants SET location_allowed = $2 WHERE id = $1 AND ended_at IS NULL",
      [id, allowed],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async listExpired(now: number, limit: number): Promise<AccessGrantRecord[]> {
    const { rows } = await this.db.query(
      `${GRANT_SELECT} WHERE ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ${toTs(1)}
       ORDER BY expires_at, id LIMIT $2`,
      [now, limit],
    );
    return rows.map(toGrant);
  }
}

export class PgAccessAuditStore implements AccessAuditStore {
  constructor(private readonly db: SqlClient) {}

  async append(e: AccessAuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO access_audit (id, at, event, actor_user_id, session_id, device_id, binding_id, invite_id,
         grant_id, grantee_user_id, role, engine_allowed, expires_at, reason)
       VALUES ($1, ${toTs(2)}, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
         CASE WHEN $13::bigint IS NULL THEN NULL ELSE ${toTs(13)} END, $14)`,
      [
        e.id,
        e.at,
        e.event,
        e.actorUserId,
        e.sessionId,
        e.deviceId,
        e.bindingId,
        e.inviteId,
        e.grantId,
        e.granteeUserId,
        e.role,
        e.engineAllowed,
        e.expiresAt,
        e.reason,
      ],
    );
  }

  async listForDevice(deviceId: string, limit: number): Promise<AccessAuditEntry[]> {
    const { rows } = await this.db.query(
      `SELECT id, ${fromTs("at")}, event, actor_user_id, session_id, device_id, binding_id, invite_id, grant_id,
         grantee_user_id, role, engine_allowed, ${fromTs("expires_at")}, reason
       FROM access_audit WHERE device_id = $1 ORDER BY seq DESC LIMIT $2`,
      [deviceId, limit],
    );
    return rows.map((row) => {
      const r = auditRow.parse(row);
      return {
        id: r.id,
        at: r.at,
        event: r.event,
        actorUserId: r.actor_user_id,
        sessionId: r.session_id,
        deviceId: r.device_id,
        bindingId: r.binding_id,
        inviteId: r.invite_id,
        grantId: r.grant_id,
        granteeUserId: r.grantee_user_id,
        role: r.role,
        engineAllowed: r.engine_allowed,
        expiresAt: r.expires_at,
        reason: r.reason,
      };
    });
  }
}
