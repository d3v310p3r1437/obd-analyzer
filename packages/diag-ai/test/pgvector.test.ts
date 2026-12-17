import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HashingEmbedder } from "../src/embedding.js";
import { migratePgVector, pgTransactionalClient } from "../src/node/index.js";
import {
  PGVECTOR_DIMENSIONS,
  PGVECTOR_MIGRATION_SQL,
  PgVectorStore,
  type SqlClient,
  type SqlTransactionalClient,
  toVectorLiteral,
} from "../src/pgvector.js";
import { indexKnowledgeBase } from "../src/vector-store.js";
import { realKb } from "./helpers.js";

/** Records every statement; answers SELECTs with `rows`. */
class FakeDb implements SqlTransactionalClient {
  readonly calls: { text: string; values: unknown[] }[] = [];
  transactions = 0;
  constructor(private readonly rows: unknown[] = []) {}
  query(text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> {
    this.calls.push({ text, values });
    return Promise.resolve({ rows: text.trim().startsWith("SELECT") ? this.rows : [] });
  }
  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    this.transactions++;
    return fn(this);
  }
}

const vec = (fill: number, n = PGVECTOR_DIMENSIONS) => new Float32Array(n).fill(fill);

describe("PgVectorStore (SQL shape)", () => {
  it("keeps sql/001_kb_pgvector.sql equal to the migration constant", async () => {
    const file = await readFile(
      fileURLToPath(new URL("../sql/001_kb_pgvector.sql", import.meta.url)),
      "utf8",
    );
    expect(file).toBe(PGVECTOR_MIGRATION_SQL);
    expect(PGVECTOR_MIGRATION_SQL).toContain(`vector(${PGVECTOR_DIMENSIONS})`);
  });

  it("writes in one transaction, with parameters only, and drops stale rows", async () => {
    const db = new FakeDb();
    const store = new PgVectorStore(db);
    const evil = "x'); DROP TABLE kb_documents; --";
    await store.replaceAll([{ id: "dtc:P0301", code: "P0301", content: evil }], [vec(0.5)], {
      kbVersion: "v1",
      model: "hash-v1-384",
    });
    expect(db.transactions).toBe(1);
    expect(db.calls).toHaveLength(2);
    for (const c of db.calls) expect(c.text).not.toContain(evil);
    expect(db.calls[0]?.values).toContain(evil);
    expect(db.calls[1]?.text).toMatch(/^DELETE FROM kb_documents/);
    expect(db.calls[1]?.values).toEqual(["v1", "hash-v1-384"]);
  });

  it("searches by cosine distance for one model and validates rows", async () => {
    const db = new FakeDb([{ id: "dtc:P0301", code: "P0301", score: "0.75" }]);
    const hits = await new PgVectorStore(db).search(vec(0.1), 500, "hash-v1-384");
    expect(hits).toEqual([{ id: "dtc:P0301", code: "P0301", score: 0.75 }]);
    expect(db.calls[0]?.text).toContain("<=>");
    expect(db.calls[0]?.values?.[1]).toBe("hash-v1-384");
    expect(db.calls[0]?.values?.[2]).toBe(50);
  });

  it("rejects wrong vector sizes and non-finite values", async () => {
    const store = new PgVectorStore(new FakeDb());
    await expect(store.search(vec(0.1, 8), 3, "m")).rejects.toThrow(RangeError);
    await expect(
      store.replaceAll([{ id: "a", code: "P0301", content: "" }], [vec(0.1, 8)], {
        kbVersion: "v",
        model: "m",
      }),
    ).rejects.toThrow(RangeError);
    expect(() => toVectorLiteral(new Float32Array([1, Number.NaN]))).toThrow(RangeError);
    expect(toVectorLiteral(new Float32Array([0.5, -1]))).toBe("[0.5,-1]");
  });

  it("reports an index only when exactly one version and model are stored", async () => {
    expect(await new PgVectorStore(new FakeDb([])).currentIndex()).toBeNull();
    const one = new FakeDb([{ kb_version: "v1", embedding_model: "m" }]);
    expect(await new PgVectorStore(one).currentIndex()).toEqual({ kbVersion: "v1", model: "m" });
    const two = new FakeDb([
      { kb_version: "v1", embedding_model: "m" },
      { kb_version: "v2", embedding_model: "m" },
    ]);
    expect(await new PgVectorStore(two).currentIndex()).toBeNull();
  });

  it("wraps a pg pool: BEGIN/COMMIT, ROLLBACK on error, always releases", async () => {
    const log: string[] = [];
    const client = {
      query: (text: string) => {
        log.push(text);
        return Promise.resolve({ rows: [] });
      },
      release: () => log.push("release"),
    };
    const db = pgTransactionalClient({ query: client.query, connect: () => Promise.resolve(client) });
    await db.transaction(async (tx) => tx.query("SELECT 1"));
    await expect(db.transaction(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(log).toEqual(["BEGIN", "SELECT 1", "COMMIT", "release", "BEGIN", "ROLLBACK", "release"]);
  });
});

// Runs against a real PostgreSQL with pgvector when OBDA_PG_URL is set (CI starts one).
const pgUrl = process.env.OBDA_PG_URL;

describe.skipIf(!pgUrl)("PgVectorStore against PostgreSQL + pgvector", () => {
  let end: (() => Promise<void>) | undefined;
  afterAll(async () => {
    await end?.();
  });

  it("migrates, indexes the KB and finds a code by meaning of its text", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: pgUrl, max: 2 });
    end = () => pool.end();
    await migratePgVector(pool);
    await migratePgVector(pool); // idempotent
    const db = pgTransactionalClient(pool);
    const store = new PgVectorStore(db);
    const embedder = new HashingEmbedder();
    const { entries, version } = await realKb();

    expect(await indexKnowledgeBase(entries, version, embedder, store)).toBe(true);
    expect(await indexKnowledgeBase(entries, version, embedder, store)).toBe(false);
    expect(await store.currentIndex()).toEqual({ kbVersion: version, model: embedder.model });

    const hits = await store.search(embedder.embedOne("1-р цилиндрийн лаа элэгдсэн"), 5, embedder.model);
    expect(hits.map((h) => h.code)).toContain("P0301");

    // A new KB version replaces the old rows.
    const fewer = entries.slice(0, 10);
    expect(await indexKnowledgeBase(fewer, "smaller", embedder, store)).toBe(true);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM kb_documents");
    expect(rows[0]).toEqual({ n: 10 });
  }, 60_000);
});
