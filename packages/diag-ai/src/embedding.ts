import { tokenize } from "./text.js";

/**
 * Turns text into a fixed-length vector for similarity search. Swappable: the default below needs no
 * network or paid account; a hosted or local multilingual embedding model can replace it later
 * (owner decision, docs/OWNER-ACTIONS.md §6). Vectors from different models must never be compared, so
 * every stored vector carries `model`.
 */
export interface Embedder {
  /** Stable id stored with each vector, e.g. "hash-v1-384". Change it whenever the output changes. */
  readonly model: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

/** FNV-1a, 32 bit. Not cryptographic: only spreads features over vector slots. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const HASH_EMBEDDING_DIMENSIONS = 384;

/**
 * Deterministic "hashing trick" embedder: word unigrams plus character trigrams inside words, each hashed to
 * a signed slot, then L2-normalised. It matches shared words and word stems (useful for Mongolian
 * inflection: "тоормос", "тоормосны") but knows no synonyms. Good enough as a free default and for tests;
 * a real embedding model will retrieve better.
 */
export class HashingEmbedder implements Embedder {
  readonly model: string;
  constructor(readonly dimensions: number = HASH_EMBEDDING_DIMENSIONS) {
    if (!Number.isInteger(dimensions) || dimensions < 16 || dimensions > 4096) {
      throw new RangeError("dimensions must be an integer between 16 and 4096");
    }
    this.model = `hash-v1-${dimensions}`;
  }

  embed(texts: readonly string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map((t) => this.embedOne(t)));
  }

  embedOne(text: string): Float32Array {
    const v = new Float32Array(this.dimensions);
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      const slot = h % this.dimensions;
      v[slot] = (v[slot] ?? 0) + ((h & 0x80000000) === 0 ? weight : -weight);
    };
    for (const word of tokenize(text)) {
      add(`w:${word}`, 1);
      const padded = ` ${word} `;
      for (let i = 0; i + 3 <= padded.length; i++) add(`c:${padded.slice(i, i + 3)}`, 0.5);
    }
    return l2Normalize(v);
  }
}

export function l2Normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  if (sum === 0) return v;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) * inv;
  return v;
}

/** Cosine similarity; 0 when either vector is all zeros. Throws on a length mismatch. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError("vector length mismatch");
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
