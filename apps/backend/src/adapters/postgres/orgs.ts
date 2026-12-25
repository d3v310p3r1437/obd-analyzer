import { z } from "zod";
import { ORG_KINDS, ORG_ROLES, type OrgRole } from "../../access/roles.js";
import {
  type DeviceLinkEndReason,
  type MemberEndReason,
  ORG_AUDIT_EVENTS,
  type OrgAuditEntry,
  type OrgAuditStore,
  type OrgDeviceLinkRecord,
  type OrgGroupRecord,
  type OrgMemberInviteRecord,
  type OrgMemberRecord,
  type OrgRecord,
  type OrgStore,
  type ServiceTokenRecord,
} from "../../ports/orgs.js";
import type { SqlClient, SqlTransactionalClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * Organizations (migration `007_organizations`, DATA_STORE=postgres; docs/specs/access-control.md §6):
 * fleets and workshops, members, single-use member invites (keyed hash of the token only), groups of cars,
 * car links (fleet: the owner put the car in; service: a workshop's time-limited look) and the car owners'
 * single-use service codes, with an append-only audit. Partial unique indexes keep one open membership per
 * person and organization, one open fleet per car and ownership period, and one open link per car and
 * organization. Every value is a query parameter. The SQL is literal text: a migration never changes once it
 * may have run, so a role or event added later needs a new migration.
 */
export const ORGS_SQL = `CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('fleet', 'workshop')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  closed_at timestamptz
);

CREATE TABLE IF NOT EXISTS organization_groups (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL,
  deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS organization_groups_org ON organization_groups (org_id, created_at);

CREATE TABLE IF NOT EXISTS organization_members (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'fleet_manager', 'supervisor', 'mechanic', 'driver', 'viewer')),
  group_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(group_ids) <= 50),
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('removed', 'left', 'org_closed', 'account_deleted')),
  invite_id uuid,
  CHECK (num_nulls(ended_at, end_reason) IN (0, 2))
);

CREATE INDEX IF NOT EXISTS organization_members_org ON organization_members (org_id, created_at);
CREATE INDEX IF NOT EXISTS organization_members_user ON organization_members (user_id, created_at)
  WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS organization_members_one_open ON organization_members (org_id, user_id)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS organization_invites (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'fleet_manager', 'supervisor', 'mechanic', 'driver', 'viewer')),
  group_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(group_ids) <= 50),
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id) ON DELETE SET NULL,
  cancelled_at timestamptz
);

CREATE INDEX IF NOT EXISTS organization_invites_org ON organization_invites (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS organization_devices (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('fleet', 'service')),
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  group_id uuid REFERENCES organization_groups (id) ON DELETE SET NULL,
  engine_member_ids uuid[] NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('removed', 'expired', 'org_closed', 'account_deleted')),
  CHECK (num_nulls(ended_at, end_reason) IN (0, 2)),
  CHECK (kind <> 'service' OR expires_at IS NOT NULL),
  CHECK (kind = 'fleet' OR (group_id IS NULL AND cardinality(engine_member_ids) = 0))
);

CREATE INDEX IF NOT EXISTS organization_devices_org ON organization_devices (org_id, created_at);
CREATE INDEX IF NOT EXISTS organization_devices_device ON organization_devices (device_id, created_at)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS organization_devices_expiry ON organization_devices (expires_at)
  WHERE ended_at IS NULL AND expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS organization_devices_one_fleet ON organization_devices (device_id, binding_id)
  WHERE ended_at IS NULL AND kind = 'fleet';
CREATE UNIQUE INDEX IF NOT EXISTS organization_devices_one_per_org ON organization_devices (org_id, device_id)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS service_access_tokens (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  link_ttl_ms bigint NOT NULL CHECK (link_ttl_ms > 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  redeemed_by_org uuid REFERENCES organizations (id) ON DELETE SET NULL,
  cancelled_at timestamptz
);

CREATE INDEX IF NOT EXISTS service_access_tokens_binding ON service_access_tokens
  (device_id, binding_id, created_at DESC);

CREATE TABLE IF NOT EXISTS organization_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN (
    'org_created', 'org_closed', 'member_invited', 'member_invite_cancelled', 'member_joined',
    'member_updated', 'member_removed', 'member_left', 'member_ended', 'group_created', 'group_deleted',
    'device_added', 'device_moved', 'device_removed', 'device_ended', 'engine_changed',
    'service_token_created', 'service_token_cancelled', 'service_started', 'service_ended',
    'service_expired')),
  actor_user_id uuid,
  session_id uuid,
  org_id uuid,
  member_id uuid,
  device_id text COLLATE "C",
  binding_id uuid,
  role text CHECK (role IN ('owner', 'admin', 'fleet_manager', 'supervisor', 'mechanic', 'driver', 'viewer')),
  detail text CHECK (char_length(detail) <= 200)
);

CREATE INDEX IF NOT EXISTS organization_audit_org ON organization_audit (org_id, seq DESC)
  WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS organization_audit_device ON organization_audit (device_id, seq DESC)
  WHERE device_id IS NOT NULL;

CREATE OR REPLACE FUNCTION organization_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'organization_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER organization_audit_append_only
  BEFORE UPDATE OR DELETE ON organization_audit
  FOR EACH ROW EXECUTE FUNCTION organization_audit_append_only();

CREATE OR REPLACE TRIGGER organization_audit_no_truncate
  BEFORE TRUNCATE ON organization_audit
  FOR EACH STATEMENT EXECUTE FUNCTION organization_audit_append_only();
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string) => UUID.test(s);
const HASH = /^[0-9a-f]{64}$/;
const msOrNull = msSchema.nullable();
const role = z.enum(ORG_ROLES);
const ids = z.array(z.string());
/** Nullable timestamp parameter: `$n` is epoch ms or null. */
const tsOrNull = (n: number) => `CASE WHEN $${n}::bigint IS NULL THEN NULL ELSE ${toTs(n)} END`;

const orgRow = z.object({
  id: z.string(),
  kind: z.enum(ORG_KINDS),
  name: z.string(),
  created_by: z.string().nullable(),
  created_at: msSchema,
  closed_at: msOrNull,
});

const memberRow = z.object({
  id: z.string(),
  org_id: z.string(),
  user_id: z.string(),
  role,
  group_ids: ids,
  label: z.string().nullable(),
  created_at: msSchema,
  ended_at: msOrNull,
  end_reason: z.enum(["removed", "left", "org_closed", "account_deleted"]).nullable(),
  invite_id: z.string().nullable(),
});

const inviteRow = z.object({
  id: z.string(),
  org_id: z.string(),
  created_by: z.string().nullable(),
  token_hash: z.string(),
  role,
  group_ids: ids,
  label: z.string().nullable(),
  created_at: msSchema,
  expires_at: msSchema,
  accepted_at: msOrNull,
  accepted_by: z.string().nullable(),
  cancelled_at: msOrNull,
});

const groupRow = z.object({
  id: z.string(),
  org_id: z.string(),
  name: z.string(),
  created_at: msSchema,
  deleted_at: msOrNull,
});

const linkRow = z.object({
  id: z.string(),
  org_id: z.string(),
  kind: z.enum(["fleet", "service"]),
  device_id: z.string(),
  binding_id: z.string(),
  owner_user_id: z.string(),
  group_id: z.string().nullable(),
  engine_member_ids: ids,
  created_by: z.string().nullable(),
  created_at: msSchema,
  expires_at: msOrNull,
  ended_at: msOrNull,
  end_reason: z.enum(["removed", "expired", "org_closed", "account_deleted"]).nullable(),
});

const tokenRow = z.object({
  id: z.string(),
  device_id: z.string(),
  binding_id: z.string(),
  owner_user_id: z.string(),
  token_hash: z.string(),
  link_ttl_ms: msSchema,
  created_at: msSchema,
  expires_at: msSchema,
  redeemed_at: msOrNull,
  redeemed_by_org: z.string().nullable(),
  cancelled_at: msOrNull,
});

const auditRow = z.object({
  id: z.string(),
  at: msSchema,
  event: z.enum(ORG_AUDIT_EVENTS),
  actor_user_id: z.string().nullable(),
  session_id: z.string().nullable(),
  org_id: z.string().nullable(),
  member_id: z.string().nullable(),
  device_id: z.string().nullable(),
  binding_id: z.string().nullable(),
  role: role.nullable(),
  detail: z.string().nullable(),
});

function toOrg(row: unknown): OrgRecord {
  const r = orgRow.parse(row);
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    createdBy: r.created_by,
    createdAt: r.created_at,
    closedAt: r.closed_at,
  };
}

function toMember(row: unknown): OrgMemberRecord {
  const r = memberRow.parse(row);
  return {
    id: r.id,
    orgId: r.org_id,
    userId: r.user_id,
    role: r.role,
    groupIds: r.group_ids,
    label: r.label,
    createdAt: r.created_at,
    endedAt: r.ended_at,
    endReason: r.end_reason,
    inviteId: r.invite_id,
  };
}

function toInvite(row: unknown): OrgMemberInviteRecord {
  const r = inviteRow.parse(row);
  return {
    id: r.id,
    orgId: r.org_id,
    createdBy: r.created_by,
    tokenHash: r.token_hash,
    role: r.role,
    groupIds: r.group_ids,
    label: r.label,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at,
    acceptedBy: r.accepted_by,
    cancelledAt: r.cancelled_at,
  };
}

function toGroup(row: unknown): OrgGroupRecord {
  const r = groupRow.parse(row);
  return { id: r.id, orgId: r.org_id, name: r.name, createdAt: r.created_at, deletedAt: r.deleted_at };
}

function toLink(row: unknown): OrgDeviceLinkRecord {
  const r = linkRow.parse(row);
  return {
    id: r.id,
    orgId: r.org_id,
    kind: r.kind,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    ownerUserId: r.owner_user_id,
    groupId: r.group_id,
    engineMemberIds: r.engine_member_ids,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    endedAt: r.ended_at,
    endReason: r.end_reason,
  };
}

function toToken(row: unknown): ServiceTokenRecord {
  const r = tokenRow.parse(row);
  return {
    id: r.id,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    ownerUserId: r.owner_user_id,
    tokenHash: r.token_hash,
    linkTtlMs: r.link_ttl_ms,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    redeemedAt: r.redeemed_at,
    redeemedByOrg: r.redeemed_by_org,
    cancelledAt: r.cancelled_at,
  };
}

const ORG_SELECT = `SELECT id, kind, name, created_by, ${fromTs("created_at")}, ${fromTs("closed_at")}
  FROM organizations`;
const MEMBER_SELECT = `SELECT id, org_id, user_id, role, group_ids::text[] AS group_ids, label,
  ${fromTs("created_at")}, ${fromTs("ended_at")}, end_reason, invite_id FROM organization_members`;
const INVITE_SELECT = `SELECT id, org_id, created_by, token_hash, role, group_ids::text[] AS group_ids, label,
  ${fromTs("created_at")}, ${fromTs("expires_at")}, ${fromTs("accepted_at")}, accepted_by, ${fromTs("cancelled_at")}
  FROM organization_invites`;
const GROUP_SELECT = `SELECT id, org_id, name, ${fromTs("created_at")}, ${fromTs("deleted_at")}
  FROM organization_groups`;
const LINK_SELECT = `SELECT id, org_id, kind, device_id, binding_id, owner_user_id, group_id,
  engine_member_ids::text[] AS engine_member_ids, created_by, ${fromTs("created_at")}, ${fromTs("expires_at")},
  ${fromTs("ended_at")}, end_reason FROM organization_devices`;
const TOKEN_SELECT = `SELECT id, device_id, binding_id, owner_user_id, token_hash, link_ttl_ms, ${fromTs("created_at")},
  ${fromTs("expires_at")}, ${fromTs("redeemed_at")}, redeemed_by_org, ${fromTs("cancelled_at")}
  FROM service_access_tokens`;

/** Thrown inside a transaction to roll it back. */
class Refused extends Error {}

const countRow = z.object({ open: z.coerce.number().int().nonnegative() });

const isUniqueViolation = (err: unknown) =>
  typeof err === "object" && err !== null && "code" in err && (err as { code: unknown }).code === "23505";

async function insertMember(db: SqlClient, m: OrgMemberRecord): Promise<void> {
  await db.query(
    `INSERT INTO organization_members (id, org_id, user_id, role, group_ids, label, created_at, ended_at, end_reason,
       invite_id)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, ${toTs(7)}, ${tsOrNull(8)}, $9, $10)`,
    [m.id, m.orgId, m.userId, m.role, m.groupIds, m.label, m.createdAt, m.endedAt, m.endReason, m.inviteId],
  );
}

async function insertLink(db: SqlClient, l: OrgDeviceLinkRecord): Promise<void> {
  await db.query(
    `INSERT INTO organization_devices (id, org_id, kind, device_id, binding_id, owner_user_id, group_id,
       engine_member_ids, created_by, created_at, expires_at, ended_at, end_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, ${toTs(10)}, ${tsOrNull(11)}, ${tsOrNull(12)}, $13)`,
    [
      l.id,
      l.orgId,
      l.kind,
      l.deviceId,
      l.bindingId,
      l.ownerUserId,
      l.groupId,
      l.engineMemberIds,
      l.createdBy,
      l.createdAt,
      l.expiresAt,
      l.endedAt,
      l.endReason,
    ],
  );
}

export class PgOrgStore implements OrgStore {
  constructor(private readonly db: SqlTransactionalClient) {}

  async createOrg(org: OrgRecord, owner: OrgMemberRecord): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO organizations (id, kind, name, created_by, created_at, closed_at)
         VALUES ($1, $2, $3, $4, ${toTs(5)}, ${tsOrNull(6)})`,
        [org.id, org.kind, org.name, org.createdBy, org.createdAt, org.closedAt],
      );
      await insertMember(tx, owner);
    });
  }

  async getOrg(id: string): Promise<OrgRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${ORG_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toOrg(rows[0]);
  }

  async closeOrg(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const r = await this.db.query(
      `UPDATE organizations SET closed_at = ${toTs(2)} WHERE id = $1 AND closed_at IS NULL`,
      [id, at],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async getMember(id: string): Promise<OrgMemberRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${MEMBER_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toMember(rows[0]);
  }

  async listMembers(orgId: string): Promise<OrgMemberRecord[]> {
    if (!isUuid(orgId)) return [];
    const { rows } = await this.db.query(`${MEMBER_SELECT} WHERE org_id = $1 ORDER BY created_at, id`, [
      orgId,
    ]);
    return rows.map(toMember);
  }

  async listOpenMembershipsForUser(userId: string): Promise<OrgMemberRecord[]> {
    if (!isUuid(userId)) return [];
    const { rows } = await this.db.query(
      `${MEMBER_SELECT} WHERE user_id = $1 AND ended_at IS NULL ORDER BY created_at, id`,
      [userId],
    );
    return rows.map(toMember);
  }

  async updateMember(id: string, r: OrgRole, groupIds: string[]): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_members SET role = $2, group_ids = $3::uuid[] WHERE id = $1 AND ended_at IS NULL`,
      [id, r, groupIds],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async endMember(id: string, at: number, reason: MemberEndReason): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_members SET ended_at = ${toTs(2)}, end_reason = $3 WHERE id = $1 AND ended_at IS NULL`,
      [id, at, reason],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async putMemberInvite(i: OrgMemberInviteRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO organization_invites (id, org_id, created_by, token_hash, role, group_ids, label, created_at,
         expires_at, accepted_at, accepted_by, cancelled_at)
       VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, ${toTs(8)}, ${toTs(9)}, ${tsOrNull(10)}, $11, ${tsOrNull(12)})`,
      [
        i.id,
        i.orgId,
        i.createdBy,
        i.tokenHash,
        i.role,
        i.groupIds,
        i.label,
        i.createdAt,
        i.expiresAt,
        i.acceptedAt,
        i.acceptedBy,
        i.cancelledAt,
      ],
    );
  }

  async getMemberInvite(id: string): Promise<OrgMemberInviteRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${INVITE_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toInvite(rows[0]);
  }

  async getMemberInviteByTokenHash(tokenHash: string): Promise<OrgMemberInviteRecord | null> {
    if (!HASH.test(tokenHash)) return null;
    const { rows } = await this.db.query(`${INVITE_SELECT} WHERE token_hash = $1`, [tokenHash]);
    return rows[0] === undefined ? null : toInvite(rows[0]);
  }

  async listMemberInvites(orgId: string): Promise<OrgMemberInviteRecord[]> {
    if (!isUuid(orgId)) return [];
    const { rows } = await this.db.query(
      `${INVITE_SELECT} WHERE org_id = $1 ORDER BY created_at DESC, id DESC`,
      [orgId],
    );
    return rows.map(toInvite);
  }

  async cancelMemberInvite(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_invites SET cancelled_at = ${toTs(2)}
       WHERE id = $1 AND accepted_at IS NULL AND cancelled_at IS NULL`,
      [id, at],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async acceptMemberInvite(inviteId: string, member: OrgMemberRecord, maxMembers?: number): Promise<boolean> {
    if (!isUuid(inviteId)) return false;
    try {
      await this.db.transaction(async (tx) => {
        // One join per organization at a time: the member count and the insert are one step.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`obda-org:${member.orgId}`]);
        if (maxMembers !== undefined) {
          const { rows } = await tx.query(
            "SELECT count(*) AS open FROM organization_members WHERE org_id = $1 AND ended_at IS NULL",
            [member.orgId],
          );
          if (countRow.parse(rows[0]).open >= maxMembers) throw new Refused();
        }
        // The invite's end is checked here again: it may have passed since the service read it.
        const taken = await tx.query(
          `UPDATE organization_invites SET accepted_at = ${toTs(2)}, accepted_by = $3
           WHERE id = $1 AND accepted_at IS NULL AND cancelled_at IS NULL AND expires_at > ${toTs(2)}`,
          [inviteId, member.createdAt, member.userId],
        );
        if ((taken.rowCount ?? 0) !== 1) throw new Refused();
        await insertMember(tx, member);
      });
      return true;
    } catch (err) {
      if (err instanceof Refused || isUniqueViolation(err)) return false;
      throw err;
    }
  }

  async putGroup(g: OrgGroupRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO organization_groups (id, org_id, name, created_at, deleted_at)
       VALUES ($1, $2, $3, ${toTs(4)}, ${tsOrNull(5)})`,
      [g.id, g.orgId, g.name, g.createdAt, g.deletedAt],
    );
  }

  async listGroups(orgId: string): Promise<OrgGroupRecord[]> {
    if (!isUuid(orgId)) return [];
    const { rows } = await this.db.query(
      `${GROUP_SELECT} WHERE org_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
      [orgId],
    );
    return rows.map(toGroup);
  }

  async deleteGroup(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_groups SET deleted_at = ${toTs(2)} WHERE id = $1 AND deleted_at IS NULL`,
      [id, at],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async addDeviceLink(link: OrgDeviceLinkRecord): Promise<boolean> {
    try {
      await insertLink(this.db, link);
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  async getDeviceLink(id: string): Promise<OrgDeviceLinkRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.db.query(`${LINK_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toLink(rows[0]);
  }

  async listDeviceLinks(orgId: string): Promise<OrgDeviceLinkRecord[]> {
    if (!isUuid(orgId)) return [];
    const { rows } = await this.db.query(`${LINK_SELECT} WHERE org_id = $1 ORDER BY created_at, id`, [orgId]);
    return rows.map(toLink);
  }

  async listOpenLinksForDevice(deviceId: string): Promise<OrgDeviceLinkRecord[]> {
    const { rows } = await this.db.query(
      `${LINK_SELECT} WHERE device_id = $1 AND ended_at IS NULL ORDER BY created_at, id`,
      [deviceId],
    );
    return rows.map(toLink);
  }

  async updateDeviceLink(id: string, groupId: string | null, engineMemberIds: string[]): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_devices SET group_id = $2, engine_member_ids = $3::uuid[]
       WHERE id = $1 AND ended_at IS NULL`,
      [id, groupId, engineMemberIds],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async endDeviceLink(id: string, at: number, reason: DeviceLinkEndReason): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE organization_devices SET ended_at = ${toTs(2)}, end_reason = $3 WHERE id = $1 AND ended_at IS NULL`,
      [id, at, reason],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async listExpiredLinks(now: number, limit: number): Promise<OrgDeviceLinkRecord[]> {
    const { rows } = await this.db.query(
      `${LINK_SELECT} WHERE ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ${toTs(1)}
       ORDER BY expires_at, id LIMIT $2`,
      [now, limit],
    );
    return rows.map(toLink);
  }

  async putServiceToken(t: ServiceTokenRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO service_access_tokens (id, device_id, binding_id, owner_user_id, token_hash, link_ttl_ms,
         created_at, expires_at, redeemed_at, redeemed_by_org, cancelled_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${toTs(7)}, ${toTs(8)}, ${tsOrNull(9)}, $10, ${tsOrNull(11)})`,
      [
        t.id,
        t.deviceId,
        t.bindingId,
        t.ownerUserId,
        t.tokenHash,
        t.linkTtlMs,
        t.createdAt,
        t.expiresAt,
        t.redeemedAt,
        t.redeemedByOrg,
        t.cancelledAt,
      ],
    );
  }

  async getServiceTokenByHash(tokenHash: string): Promise<ServiceTokenRecord | null> {
    if (!HASH.test(tokenHash)) return null;
    const { rows } = await this.db.query(`${TOKEN_SELECT} WHERE token_hash = $1`, [tokenHash]);
    return rows[0] === undefined ? null : toToken(rows[0]);
  }

  async listServiceTokens(deviceId: string, bindingId: string): Promise<ServiceTokenRecord[]> {
    if (!isUuid(bindingId)) return [];
    const { rows } = await this.db.query(
      `${TOKEN_SELECT} WHERE device_id = $1 AND binding_id = $2 ORDER BY created_at DESC, id DESC`,
      [deviceId, bindingId],
    );
    return rows.map(toToken);
  }

  async cancelServiceToken(id: string, at: number): Promise<boolean> {
    if (!isUuid(id)) return false;
    const result = await this.db.query(
      `UPDATE service_access_tokens SET cancelled_at = ${toTs(2)}
       WHERE id = $1 AND redeemed_at IS NULL AND cancelled_at IS NULL`,
      [id, at],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async redeemServiceToken(tokenId: string, link: OrgDeviceLinkRecord): Promise<boolean> {
    if (!isUuid(tokenId)) return false;
    try {
      await this.db.transaction(async (tx) => {
        const taken = await tx.query(
          `UPDATE service_access_tokens SET redeemed_at = ${toTs(2)}, redeemed_by_org = $3
           WHERE id = $1 AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ${toTs(2)}`,
          [tokenId, link.createdAt, link.orgId],
        );
        if ((taken.rowCount ?? 0) !== 1) throw new Refused();
        await insertLink(tx, link);
      });
      return true;
    } catch (err) {
      if (err instanceof Refused || isUniqueViolation(err)) return false;
      throw err;
    }
  }
}

export class PgOrgAuditStore implements OrgAuditStore {
  constructor(private readonly db: SqlClient) {}

  async append(e: OrgAuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO organization_audit (id, at, event, actor_user_id, session_id, org_id, member_id, device_id,
         binding_id, role, detail)
       VALUES ($1, ${toTs(2)}, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        e.id,
        e.at,
        e.event,
        e.actorUserId,
        e.sessionId,
        e.orgId,
        e.memberId,
        e.deviceId,
        e.bindingId,
        e.role,
        e.detail,
      ],
    );
  }

  async listForOrg(orgId: string, limit: number): Promise<OrgAuditEntry[]> {
    if (!isUuid(orgId)) return [];
    return this.list("org_id = $1::uuid", orgId, limit);
  }

  async listForDevice(deviceId: string, limit: number): Promise<OrgAuditEntry[]> {
    return this.list("device_id = $1", deviceId, limit);
  }

  private async list(where: string, value: string, limit: number): Promise<OrgAuditEntry[]> {
    const { rows } = await this.db.query(
      `SELECT id, ${fromTs("at")}, event, actor_user_id, session_id, org_id, member_id, device_id, binding_id, role,
         detail FROM organization_audit WHERE ${where} ORDER BY seq DESC LIMIT $2`,
      [value, limit],
    );
    return rows.map((row) => {
      const r = auditRow.parse(row);
      return {
        id: r.id,
        at: r.at,
        event: r.event,
        actorUserId: r.actor_user_id,
        sessionId: r.session_id,
        orgId: r.org_id,
        memberId: r.member_id,
        deviceId: r.device_id,
        bindingId: r.binding_id,
        role: r.role,
        detail: r.detail,
      };
    });
  }
}
