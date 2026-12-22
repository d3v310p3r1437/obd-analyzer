CREATE TABLE IF NOT EXISTS kid_sync_state (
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
