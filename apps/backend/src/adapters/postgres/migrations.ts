import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8Encode } from "@obda/core";
import { z } from "zod";
import type { SqlTransactionalClient } from "../../ports/sql.js";
import { TELEMETRY_TIMESCALE_SQL } from "../../telemetry/timescale.js";

/**
 * Device registry table (migration `002_devices`): one row per factory device, the current binding and the
 * current mTLS certificate's metadata as nullable column groups (all set or all null). Same text as
 * `sql/002_devices.sql`; a test keeps them equal. No foreign key to users yet: the user tables are still
 * in memory (DATA_STORE), see docs/OWNER-ACTIONS.md.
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

export interface Migration {
  /** File name without `.sql` under apps/backend/sql/. Applied in this order, each exactly once. */
  id: string;
  sql: string;
}

/** Every migration, in order. Never edit one that may have run somewhere: add a new one instead. */
export const MIGRATIONS: readonly Migration[] = [
  { id: "001_telemetry_timescale", sql: TELEMETRY_TIMESCALE_SQL },
  { id: "002_devices", sql: DEVICES_SQL },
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
    const result: MigrationResult = { applied: [], alreadyApplied: [] };
    for (const m of migrations) {
      const checksum = migrationChecksum(m.sql);
      const previous = done.get(m.id);
      if (previous !== undefined) {
        if (previous !== checksum) throw new Error(`migration ${m.id} was applied with different text`);
        result.alreadyApplied.push(m.id);
        continue;
      }
      await tx.query(m.sql);
      await tx.query("INSERT INTO obda_schema_migrations (id, checksum) VALUES ($1, $2)", [m.id, checksum]);
      result.applied.push(m.id);
    }
    return result;
  });
}
