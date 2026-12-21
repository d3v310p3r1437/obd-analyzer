CREATE TABLE IF NOT EXISTS organizations (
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
