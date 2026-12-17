import { type DtcEntry, dtcEntrySchema } from "@obda/dtc-kb";
import { type Embedder, cosineSimilarity } from "./embedding.js";

/** One searchable piece of the knowledge base. Today: one document per DTC entry. */
export interface KbDocument {
  /** Stable id, also used as the citation id in AI answers: "dtc:P0301". */
  id: string;
  /** The DTC the document describes. */
  code: string;
  /** Text that is embedded and shown to the model as an excerpt. */
  content: string;
}

export interface VectorHit {
  id: string;
  code: string;
  /** Cosine similarity, -1..1 (higher = closer). */
  score: number;
}

/**
 * Storage for embedded KB documents. Implementations: `MemoryVectorStore` (default, tests, the app) and
 * `PgVectorStore` (PostgreSQL + pgvector, once hosting is decided).
 */
export interface VectorStore {
  /** Inserts or replaces documents for `model`; removes rows of older KB versions. */
  replaceAll(docs: readonly KbDocument[], vectors: readonly Float32Array[], meta: IndexMeta): Promise<void>;
  /** Top `k` documents for `model`, most similar first. */
  search(vector: Float32Array, k: number, model: string): Promise<VectorHit[]>;
  /** KB version and model of the current index, or null when empty. */
  currentIndex(): Promise<IndexMeta | null>;
}

export interface IndexMeta {
  kbVersion: string;
  model: string;
}

export function documentId(code: string): string {
  return `dtc:${code}`;
}

/** Builds the retrieval text for an entry: code, titles, description, causes and checks (mn + en). */
export function entryToDocument(raw: DtcEntry): KbDocument {
  const e = dtcEntrySchema.parse(raw);
  const parts = [
    e.code,
    e.title.mn,
    e.title.en ?? "",
    e.description.mn,
    e.description.en ?? "",
    ...e.common_causes.map((c) => c.text.mn),
    ...e.checks.map((c) => c.step.mn),
  ];
  return { id: documentId(e.code), code: e.code, content: parts.filter((p) => p.length > 0).join("\n") };
}

export class MemoryVectorStore implements VectorStore {
  private rows: { doc: KbDocument; vector: Float32Array }[] = [];
  private meta: IndexMeta | null = null;

  replaceAll(docs: readonly KbDocument[], vectors: readonly Float32Array[], meta: IndexMeta): Promise<void> {
    if (docs.length !== vectors.length) return Promise.reject(new RangeError("docs/vectors length mismatch"));
    this.rows = docs.map((doc, i) => ({ doc, vector: vectors[i] as Float32Array }));
    this.meta = { ...meta };
    return Promise.resolve();
  }

  search(vector: Float32Array, k: number, model: string): Promise<VectorHit[]> {
    if (this.meta?.model !== model) return Promise.resolve([]);
    const hits = this.rows
      .map(({ doc, vector: v }) => ({ id: doc.id, code: doc.code, score: cosineSimilarity(vector, v) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return Promise.resolve(hits.slice(0, Math.max(0, k)));
  }

  currentIndex(): Promise<IndexMeta | null> {
    return Promise.resolve(this.meta ? { ...this.meta } : null);
  }
}

/**
 * Embeds every KB entry and stores it, unless the store already holds this KB version for this model.
 * Returns true when it (re)built the index.
 */
export async function indexKnowledgeBase(
  entries: readonly unknown[],
  kbVersion: string,
  embedder: Embedder,
  store: VectorStore,
): Promise<boolean> {
  const current = await store.currentIndex();
  if (current?.kbVersion === kbVersion && current.model === embedder.model) return false;
  const docs = entries.map((e) => entryToDocument(dtcEntrySchema.parse(e)));
  const vectors = await embedder.embed(docs.map((d) => d.content));
  for (const v of vectors) {
    if (v.length !== embedder.dimensions)
      throw new RangeError("embedder returned a vector of the wrong size");
  }
  await store.replaceAll(docs, vectors, { kbVersion, model: embedder.model });
  return true;
}
