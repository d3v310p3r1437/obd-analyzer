import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8Encode } from "@obda/core";
import { z } from "zod";
import type { SqlTransactionalClient } from "../../ports/sql.js";
import { TELEMETRY_PLAIN_SQL, TELEMETRY_TIMESCALE_SQL } from "../../telemetry/timescale.js";
import { ACCESS_SQL, SHARING_POLICY_SQL } from "./access.js";
import { KID_SYNC_SQL } from "./kid-sync.js";
import { ORGS_SQL } from "./orgs.js";
import { RATE_LIMITS_SQL } from "./rate-limit.js";
import { SMS_KEY_STATE_SQL } from "./sms-key-state.js";
import { SESSION_HARDENING_SQL, STEP_UP_SQL } from "./step-up.js";

/**
 * Device registry table (migration `002_devices`): one row per factory device, the current binding and the
 * current mTLS certificate's metadata as nullable column groups (all set or all null). Same text as
 * `sql/002_devices.sql`; a test keeps them equal. The foreign key to `users` is added by
 * `004_core_stores`.
 */
export const DEVICES_SQL = `CREATE TABLE IF NOT EXISTS devices (
  id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  hardware_rev text NOT NULL,
  firmware_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'suspended', 'retired')),
  claim_code_hash text NOT NULL,
  claim_failures integer NOT NULL CHECK (claim_failures >= 0),
  claim_locked_until timestamptz,
  binding_id uuid,
  user_id uuid,
  vehicle_id uuid,
  location_consent boolean,
  claimed_at timestamptz,
  key_epoch integer NOT NULL CHECK (key_epoch >= 1),
  cert_serial text,
  cert_fingerprint_sha256 text,
  cert_not_before timestamptz,
  cert_not_after timestamptz,
  cert_issued_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_seen_at timestamptz,
  version integer NOT NULL CHECK (version >= 1),
  CHECK (num_nulls(binding_id, user_id, vehicle_id, location_consent, claimed_at) IN (0, 5)),
  CHECK (num_nulls(cert_serial, cert_fingerprint_sha256, cert_not_before, cert_not_after, cert_issued_at) IN (0, 5))
);

CREATE UNIQUE INDEX IF NOT EXISTS devices_binding ON devices (binding_id) WHERE binding_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id, id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_bound ON devices (id) WHERE binding_id IS NOT NULL;
`;

/**
 * Remote commands (migration `003_commands`, P4-01): the command records (deleted with their binding and by
 * the retention job), the per-device server counter (never deleted: the device refuses any counter it has
 * seen) and the append-only audit log. Triggers refuse UPDATE, DELETE and TRUNCATE on `command_audit` for
 * every role, so the adapter cannot change history; retention of the audit log is an owner decision
 * (docs/OWNER-ACTIONS.md) and needs its own migration. Same text as `sql/003_commands.sql`.
 */
export const COMMANDS_SQL = `CREATE TABLE IF NOT EXISTS device_commands (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  user_id uuid NOT NULL,
  command text NOT NULL CHECK (command IN ('STATUS', 'LOCATE', 'LOCK', 'UNLOCK', 'MIRROR_FOLD', 'MIRROR_UNFOLD',
    'ENGINE_START', 'ENGINE_STOP')),
  params jsonb NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'acked', 'succeeded', 'rejected', 'failed', 'expired')),
  reason text,
  result jsonb,
  ctr bigint NOT NULL CHECK (ctr BETWEEN 0 AND 4294967295),
  kid text NOT NULL CHECK (kid ~ '^[0-9a-z]{1,8}$'),
  signer_key_id text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  result_deadline_at timestamptz NOT NULL,
  acked_at timestamptz,
  completed_at timestamptz,
  version integer NOT NULL CHECK (version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS device_commands_idempotency
  ON device_commands (user_id, device_id, idempotency_key);
CREATE INDEX IF NOT EXISTS device_commands_binding
  ON device_commands (device_id, binding_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS device_commands_open
  ON device_commands (created_at, id) WHERE status IN ('queued', 'sent', 'acked');
CREATE INDEX IF NOT EXISTS device_commands_created ON device_commands (created_at);

CREATE TABLE IF NOT EXISTS device_command_counters (
  device_id text COLLATE "C" PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  last_ctr bigint NOT NULL CHECK (last_ctr BETWEEN 0 AND 4294967295)
);

CREATE TABLE IF NOT EXISTS command_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN ('denied', 'created', 'sent', 'publish_failed', 'acked', 'completed',
    'expired')),
  user_id uuid NOT NULL,
  session_id uuid,
  device_id text COLLATE "C" NOT NULL,
  command_id uuid,
  command text NOT NULL,
  status text,
  reason text,
  ctr bigint,
  kid text,
  signer_key_id text,
  has_location boolean NOT NULL
);

CREATE INDEX IF NOT EXISTS command_audit_device ON command_audit (device_id, seq DESC);

CREATE OR REPLACE FUNCTION command_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'command_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER command_audit_append_only
  BEFORE UPDATE OR DELETE ON command_audit
  FOR EACH ROW EXECUTE FUNCTION command_audit_append_only();

CREATE OR REPLACE TRIGGER command_audit_no_truncate
  BEFORE TRUNCATE ON command_audit
  FOR EACH STATEMENT EXECUTE FUNCTION command_audit_append_only();
`;

/**
 * Core data of DATA_STORE=postgres (migration `004_core_stores`): users, login codes, sessions and tokens,
 * synchronised records (vehicles, reports, service notes) with their per-user change counter, and report
 * share links. Only what the in-memory adapters keep: keyed hashes of phone numbers, codes and tokens
 * (CHECKs refuse anything but 64 hex digits, so a plain value cannot be stored by mistake) and the masked
 * phone number (a CHECK refuses 5 digits in a row). Everything a user owns is deleted with the user
 * (ON DELETE CASCADE). `devices.user_id` now references `users`: a bound device must be released before
 * its owner can be deleted (the account deletion does that first). Same text as `sql/004_core_stores.sql`.
 */
export const CORE_STORES_SQL = `CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  phone_key text COLLATE "C" NOT NULL UNIQUE CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  phone_masked text NOT NULL CHECK (char_length(phone_masked) <= 32 AND phone_masked !~ '[0-9]{5}'),
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  phone_key text COLLATE "C" PRIMARY KEY CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  code_hash text COLLATE "C" NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS otp_challenges_created ON otp_challenges (created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_name text,
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text,
  CHECK (num_nulls(revoked_at, revoke_reason) IN (0, 2))
);

CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id, created_at, id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  hash text COLLATE "C" PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE INDEX IF NOT EXISTS auth_tokens_session ON auth_tokens (session_id, kind);
CREATE INDEX IF NOT EXISTS auth_tokens_user ON auth_tokens (user_id);

CREATE TABLE IF NOT EXISTS user_records (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('vehicle', 'report', 'serviceNote')),
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  seq bigint NOT NULL CHECK (seq >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL,
  data json,
  PRIMARY KEY (user_id, kind, id),
  CHECK (deleted = (data IS NULL))
);

CREATE INDEX IF NOT EXISTS user_records_seq ON user_records (user_id, seq);
CREATE INDEX IF NOT EXISTS user_records_live ON user_records (user_id, kind, seq) WHERE NOT deleted;

CREATE TABLE IF NOT EXISTS user_record_seq (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  last_seq bigint NOT NULL CHECK (last_seq >= 1)
);

CREATE TABLE IF NOT EXISTS share_links (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  report_id uuid NOT NULL,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS share_links_user ON share_links (user_id, report_id, created_at, id);

ALTER TABLE devices
  ADD CONSTRAINT devices_user_fk FOREIGN KEY (user_id) REFERENCES users (id);
`;

export interface Migration {
  /** File name without `.sql` under apps/backend/sql/. Applied in this order, each exactly once. */
  id: string;
  sql: string;
  /**
   * The same schema for a database that does not offer `extension` (`pg_available_extensions`). Applied in
   * place of `sql` there; a database migrated with either text is accepted afterwards.
   */
  withoutExtension?: { extension: string; sql: string };
}

/** Every migration, in order. Never edit one that may have run somewhere: add a new one instead. */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: "001_telemetry_timescale",
    sql: TELEMETRY_TIMESCALE_SQL,
    withoutExtension: { extension: "timescaledb", sql: TELEMETRY_PLAIN_SQL },
  },
  { id: "002_devices", sql: DEVICES_SQL },
  { id: "003_commands", sql: COMMANDS_SQL },
  { id: "004_core_stores", sql: CORE_STORES_SQL },
  { id: "005_step_up", sql: STEP_UP_SQL },
  { id: "006_access", sql: ACCESS_SQL },
  { id: "007_organizations", sql: ORGS_SQL },
  { id: "008_rate_limits", sql: RATE_LIMITS_SQL },
  { id: "009_kid_sync", sql: KID_SYNC_SQL },
  { id: "010_sms_key_state", sql: SMS_KEY_STATE_SQL },
  { id: "011_session_hardening", sql: SESSION_HARDENING_SQL },
  { id: "012_sharing_policy", sql: SHARING_POLICY_SQL },
];

/** Arbitrary constant for `pg_advisory_xact_lock`: two instances starting together migrate one at a time. */
const MIGRATION_LOCK_KEY = 0x0b_da_06_06;

const appliedRow = z.object({ id: z.string(), checksum: z.string() });

export function migrationChecksum(sql: string): string {
  return bytesToHex(sha256(utf8Encode(sql)));
}

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
  /** Ids of `applied` that used their `withoutExtension` text (the extension was not available). */
  withoutExtension: string[];
}

/**
 * Applies the missing migrations in one transaction (all or nothing). A migration that was applied with
 * different text is refused: the database no longer matches the code and a human has to look.
 */
export async function migrate(
  db: SqlTransactionalClient,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<MigrationResult> {
  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await tx.query(
      `CREATE TABLE IF NOT EXISTS obda_schema_migrations (
         id text PRIMARY KEY,
         checksum text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const { rows } = await tx.query("SELECT id, checksum FROM obda_schema_migrations");
    const done = new Map(rows.map((r) => appliedRow.parse(r)).map((r) => [r.id, r.checksum] as const));
    const result: MigrationResult = { applied: [], alreadyApplied: [], withoutExtension: [] };
    for (const m of migrations) {
      const accepted = [m.sql, ...(m.withoutExtension ? [m.withoutExtension.sql] : [])].map(
        migrationChecksum,
      );
      const previous = done.get(m.id);
      if (previous !== undefined) {
        if (!accepted.includes(previous))
          throw new Error(`migration ${m.id} was applied with different text`);
        result.alreadyApplied.push(m.id);
        continue;
      }
      let sql = m.sql;
      if (m.withoutExtension) {
        const available = await tx.query("SELECT 1 FROM pg_available_extensions WHERE name = $1", [
          m.withoutExtension.extension,
        ]);
        if (available.rows.length === 0) {
          sql = m.withoutExtension.sql;
          result.withoutExtension.push(m.id);
        }
      }
      await tx.query(sql);
      await tx.query("INSERT INTO obda_schema_migrations (id, checksum) VALUES ($1, $2)", [
        m.id,
        migrationChecksum(sql),
      ]);
      result.applied.push(m.id);
    }
    return result;
  });
}
