import { z } from "zod";
import type { IndexMeta, KbDocument, VectorHit, VectorStore } from "./vector-store.js";

/**
 * The part of a PostgreSQL client this adapter uses. `pg`'s `Pool` and `PoolClient` match it
 * structurally, so no driver is a runtime dependency of this package. Always parameterised: no value is
 * ever spliced into SQL text.
 */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** A client that can run several statements as one transaction (`pg`: `pool.connect()`). */
export interface SqlTransactionalClient extends SqlClient {
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}

/** Vector size of the `kb_documents.embedding` column. Must equal the embedder's `dimensions`. */
export const PGVECTOR_DIMENSIONS = 384;

/**
 * Schema for the KB vector index (PostgreSQL 16 + pgvector >= 0.5 for HNSW). Same text as
 * `sql/001_kb_pgvector.sql`; a test keeps them equal. Run by the migration tool once hosting exists.
 */
export const PGVECTOR_MIGRATION_SQL = `CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS kb_documents (
  id text PRIMARY KEY,
  code text NOT NULL,
  content text NOT NULL,
  kb_version text NOT NULL,
  embedding_model text NOT NULL,
  embedding vector(${PGVECTOR_DIMENSIONS}) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS kb_documents_embedding_hnsw
  ON kb_documents USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS kb_documents_model ON kb_documents (embedding_model);
`;

/** pgvector text literal "[0.1,0.2,...]". Rejects non-finite values (NaN would poison the index). */
export function toVectorLiteral(v: Float32Array): string {
  const parts: string[] = [];
  for (const x of v) {
    if (!Number.isFinite(x)) throw new RangeError("vector contains a non-finite value");
    parts.push(String(x));
  }
  return `[${parts.join(",")}]`;
}

const hitRow = z.object({ id: z.string(), code: z.string(), score: z.coerce.number() });
const metaRow = z.object({ kb_version: z.string(), embedding_model: z.string() });

export class PgVectorStore implements VectorStore {
  constructor(
    private readonly db: SqlTransactionalClient,
    private readonly dimensions: number = PGVECTOR_DIMENSIONS,
  ) {}

  async replaceAll(
    docs: readonly KbDocument[],
    vectors: readonly Float32Array[],
    meta: IndexMeta,
  ): Promise<void> {
    if (docs.length !== vectors.length) throw new RangeError("docs/vectors length mismatch");
    for (const v of vectors) {
      if (v.length !== this.dimensions) throw new RangeError("vector size does not match the column");
    }
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i] as KbDocument;
        await tx.query(
          `INSERT INTO kb_documents (id, code, content, kb_version, embedding_model, embedding, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::vector, now())
           ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, content = EXCLUDED.content,
             kb_version = EXCLUDED.kb_version, embedding_model = EXCLUDED.embedding_model,
             embedding = EXCLUDED.embedding, updated_at = now()`,
          [
            doc.id,
            doc.code,
            doc.content,
            meta.kbVersion,
            meta.model,
            toVectorLiteral(vectors[i] as Float32Array),
          ],
        );
      }
      // Entries removed from the KB, or rows of another model, must not answer searches any more.
      await tx.query("DELETE FROM kb_documents WHERE kb_version <> $1 OR embedding_model <> $2", [
        meta.kbVersion,
        meta.model,
      ]);
    });
  }

  async search(vector: Float32Array, k: number, model: string): Promise<VectorHit[]> {
    if (vector.length !== this.dimensions) throw new RangeError("vector size does not match the column");
    const limit = Math.max(0, Math.min(50, Math.floor(k)));
    if (limit === 0) return [];
    const { rows } = await this.db.query(
      `SELECT id, code, 1 - (embedding <=> $1::vector) AS score
       FROM kb_documents WHERE embedding_model = $2
       ORDER BY embedding <=> $1::vector, id LIMIT $3`,
      [toVectorLiteral(vector), model, limit],
    );
    return rows.map((r) => hitRow.parse(r));
  }

  async currentIndex(): Promise<IndexMeta | null> {
    const { rows } = await this.db.query(
      `SELECT kb_version, embedding_model FROM kb_documents
       GROUP BY kb_version, embedding_model ORDER BY count(*) DESC LIMIT 2`,
    );
    // Exactly one (version, model) pair means a complete index; anything else is rebuilt.
    if (rows.length !== 1) return null;
    const row = metaRow.parse(rows[0]);
    return { kbVersion: row.kb_version, model: row.embedding_model };
  }
}
