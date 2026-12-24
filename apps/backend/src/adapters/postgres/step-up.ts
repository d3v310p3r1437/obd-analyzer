import { z } from "zod";
import type { StepUpChallengeRecord, StepUpKeyRecord, StepUpStore } from "../../ports/step-up.js";
import type { SqlClient } from "../../ports/sql.js";
import { fromTs, msSchema, toTs } from "./devices.js";

/**
 * Step-up keys and challenges (migration `005_step_up`, DATA_STORE=postgres). Both tables reference the
 * session, so revoking is not enough to drop them but deleting a session or a user is. Every value is a
 * query parameter.
 */
export const STEP_UP_SQL = `CREATE TABLE IF NOT EXISTS step_up_keys (
  session_id uuid PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{87}$'),
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS step_up_challenges (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose text NOT NULL
    CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64})$'),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS step_up_challenges_expiry ON step_up_challenges (expires_at);
`;

/**
 * Migration `011_session_hardening` (SECURITY-REVIEW): sessions remember which kind of client signed in
 * (`app` or `web`; existing sessions count as `app`), indexes for the retention job (ended sessions and
 * share links), and the step-up purposes that name one action each (`@obda/protocol` `isStepUpPurpose`).
 * Pending challenges of the old catch-all `share:<device>` purpose (at most 60 s old) are dropped first.
 * Same text as `sql/011_session_hardening.sql`.
 */
export const SESSION_HARDENING_SQL = `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_kind text NOT NULL DEFAULT 'app'
  CHECK (client_kind IN ('app', 'web'));

CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS sessions_revoked ON sessions (revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS share_links_expires ON share_links (expires_at);

DELETE FROM step_up_challenges WHERE purpose !~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:invite|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$';
ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:invite|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$');
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string) => UUID.test(s);

const keyRow = z.object({
  session_id: z.string(),
  user_id: z.string(),
  public_key: z.string(),
  created_at: msSchema,
});

const challengeRow = z.object({
  id: z.string(),
  session_id: z.string(),
  user_id: z.string(),
  purpose: z.string(),
  nonce: z.string(),
  created_at: msSchema,
  expires_at: msSchema,
});

function toChallenge(row: unknown): StepUpChallengeRecord {
  const r = challengeRow.parse(row);
  return {
    id: r.id,
    sessionId: r.session_id,
    userId: r.user_id,
    purpose: r.purpose,
    nonce: r.nonce,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
}

const CHALLENGE_COLUMNS = `id, session_id, user_id, purpose, nonce, ${fromTs("created_at")}, ${fromTs("expires_at")}`;

export class PgStepUpStore implements StepUpStore {
  constructor(private readonly db: SqlClient) {}

  async putKey(k: StepUpKeyRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO step_up_keys (session_id, user_id, public_key, created_at) VALUES ($1, $2, $3, ${toTs(4)})
       ON CONFLICT (session_id) DO UPDATE SET user_id = EXCLUDED.user_id, public_key = EXCLUDED.public_key,
         created_at = EXCLUDED.created_at`,
      [k.sessionId, k.userId, k.publicKey, k.createdAt],
    );
  }

  async getKey(sessionId: string): Promise<StepUpKeyRecord | null> {
    if (!isUuid(sessionId)) return null;
    const { rows } = await this.db.query(
      `SELECT session_id, user_id, public_key, ${fromTs("created_at")} FROM step_up_keys WHERE session_id = $1`,
      [sessionId],
    );
    if (rows[0] === undefined) return null;
    const r = keyRow.parse(rows[0]);
    return { sessionId: r.session_id, userId: r.user_id, publicKey: r.public_key, createdAt: r.created_at };
  }

  async putChallenge(c: StepUpChallengeRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO step_up_challenges (id, session_id, user_id, purpose, nonce, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, ${toTs(6)}, ${toTs(7)})`,
      [c.id, c.sessionId, c.userId, c.purpose, c.nonce, c.createdAt, c.expiresAt],
    );
  }

  async takeChallenge(id: string, sessionId: string): Promise<StepUpChallengeRecord | null> {
    if (!isUuid(id) || !isUuid(sessionId)) return null;
    // DELETE ... RETURNING is atomic: of two concurrent uses only one gets the row.
    const { rows } = await this.db.query(
      `DELETE FROM step_up_challenges WHERE id = $1 AND session_id = $2 RETURNING ${CHALLENGE_COLUMNS}`,
      [id, sessionId],
    );
    return rows[0] === undefined ? null : toChallenge(rows[0]);
  }

  async deleteExpiredChallenges(cutoff: number): Promise<number> {
    const result = await this.db.query(`DELETE FROM step_up_challenges WHERE expires_at < ${toTs(1)}`, [
      cutoff,
    ]);
    return result.rowCount ?? 0;
  }

  /** Keys and challenges of these sessions (the database also drops them with a deleted session). */
  async deleteForSessions(sessionIds: readonly string[]): Promise<void> {
    const ids = sessionIds.filter(isUuid);
    if (ids.length === 0) return;
    await this.db.query("DELETE FROM step_up_challenges WHERE session_id = ANY($1::uuid[])", [ids]);
    await this.db.query("DELETE FROM step_up_keys WHERE session_id = ANY($1::uuid[])", [ids]);
  }
}
