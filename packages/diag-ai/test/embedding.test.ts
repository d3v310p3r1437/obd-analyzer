import { describe, expect, it } from "vitest";
import { HashingEmbedder, cosineSimilarity, l2Normalize } from "../src/embedding.js";
import { MemoryVectorStore, entryToDocument, indexKnowledgeBase } from "../src/vector-store.js";
import { realKb } from "./helpers.js";

describe("HashingEmbedder", () => {
  const embedder = new HashingEmbedder();

  it("is deterministic, normalised and has the configured size", async () => {
    const [a, b] = await embedder.embed(["Тоормос сул байна", "Тоормос сул байна"]);
    expect(a).toHaveLength(384);
    expect(a).toEqual(b);
    expect(cosineSimilarity(a as Float32Array, a as Float32Array)).toBeCloseTo(1, 5);
    expect(embedder.model).toBe("hash-v1-384");
  });

  it("puts inflected Mongolian words closer than unrelated text", () => {
    const base = embedder.embedOne("тоормосны дөрөө");
    const near = embedder.embedOne("тоормос дөрөө сул");
    const far = embedder.embedOne("катализатор хуучирсан");
    expect(cosineSimilarity(base, near)).toBeGreaterThan(cosineSimilarity(base, far));
  });

  it("rejects silly sizes and handles empty text", () => {
    expect(() => new HashingEmbedder(3)).toThrow(RangeError);
    expect(cosineSimilarity(embedder.embedOne(""), embedder.embedOne("лаа"))).toBe(0);
    const n = l2Normalize(new Float32Array([3, 4]));
    expect(n[0]).toBeCloseTo(0.6, 6);
    expect(n[1]).toBeCloseTo(0.8, 6);
  });
});

describe("MemoryVectorStore and indexing", () => {
  it("indexes the real KB once per version and finds a misfire code from its description", async () => {
    const { entries, version } = await realKb();
    const embedder = new HashingEmbedder();
    const store = new MemoryVectorStore();
    expect(await indexKnowledgeBase(entries, version, embedder, store)).toBe(true);
    expect(await indexKnowledgeBase(entries, version, embedder, store)).toBe(false);
    expect(await indexKnowledgeBase(entries, "other", embedder, store)).toBe(true);

    const hits = await store.search(embedder.embedOne("1-р цилиндрийн лаа элэгдсэн"), 5, embedder.model);
    expect(hits).toHaveLength(5);
    expect(hits.map((h) => h.code)).toContain("P0301");
    const scores = hits.map((h) => h.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    // Another model's vectors are never compared.
    expect(await store.search(embedder.embedOne("лаа"), 5, "other-model")).toEqual([]);
  });

  it("builds a document with the citation id and the Mongolian text", async () => {
    const { entries } = await realKb();
    const doc = entryToDocument(entries.find((e) => (e as { code: string }).code === "P0420") as never);
    expect(doc.id).toBe("dtc:P0420");
    expect(doc.content).toContain("Катализатор");
  });
});
