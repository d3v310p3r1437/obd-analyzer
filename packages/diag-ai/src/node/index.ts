// Node-only helpers (file system, PostgreSQL). Not exported from the package root (React Native safe).

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadEntriesFromDir } from "@obda/dtc-kb/node";
import { PGVECTOR_MIGRATION_SQL, type SqlClient, type SqlTransactionalClient } from "../pgvector.js";

/** The knowledge-base content in this repository (packages/dtc-kb/data). */
export const DEFAULT_KB_DATA_DIR = fileURLToPath(new URL("../../../dtc-kb/data/", import.meta.url));

/** Short content hash: the vector index is rebuilt whenever it changes. */
export function kbVersionOf(entries: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

/** Reads the YAML knowledge base (unvalidated entries; `DiagnosisService` validates them). */
export async function loadKnowledgeBase(
  dir: string = DEFAULT_KB_DATA_DIR,
): Promise<{ entries: unknown[]; version: string }> {
  const entries = await loadEntriesFromDir(dir);
  return { entries, version: kbVersionOf(entries) };
}

/** What this package needs from a `pg` pool. `pg.Pool` matches it structurally. */
export interface PgPoolLike extends SqlClient {
  connect(): Promise<SqlClient & { release(err?: Error | boolean): void }>;
}

/** Wraps a `pg` pool so `PgVectorStore` can run its writes in one transaction. */
export function pgTransactionalClient(pool: PgPoolLike): SqlTransactionalClient {
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** Creates the pgvector extension, table and indexes (idempotent). */
export async function migratePgVector(db: SqlClient): Promise<void> {
  await db.query(PGVECTOR_MIGRATION_SQL);
}
