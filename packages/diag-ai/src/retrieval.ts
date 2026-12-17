import type { DtcKb, KnownDtc } from "@obda/dtc-kb";
import type { RetrievalResult } from "./draft.js";
import type { Embedder } from "./embedding.js";
import type { DiagnosisRequest } from "./schema.js";
import { scrubPersonalData } from "./text.js";
import type { VectorStore } from "./vector-store.js";

export interface RetrieverOptions {
  /** How many symptom-similar entries to add. */
  relatedLimit?: number;
  /** Minimum cosine similarity for a symptom match. */
  minScore?: number;
}

/**
 * Finds the knowledge the answer may use: exact KB entries for the requested codes (with make overrides)
 * plus a few entries similar to the symptom text, found by vector search.
 */
export class Retriever {
  private readonly relatedLimit: number;
  private readonly minScore: number;

  constructor(
    private readonly kb: DtcKb,
    private readonly embedder: Embedder,
    private readonly store: VectorStore,
    options: RetrieverOptions = {},
  ) {
    this.relatedLimit = options.relatedLimit ?? 3;
    this.minScore = options.minScore ?? 0.2;
  }

  async retrieve(request: DiagnosisRequest): Promise<RetrievalResult> {
    const make = request.vehicle?.make;
    const opts = make === undefined ? {} : { make };
    const known: KnownDtc[] = [];
    const unknownCodes: string[] = [];
    const codes = [...new Set(request.dtcs.map((d) => d.code))];
    for (const code of codes) {
      const hit = this.kb.lookup(code, opts);
      if (hit.known) known.push(hit);
      else unknownCodes.push(code);
    }

    const related: KnownDtc[] = [];
    const symptoms = request.symptoms?.trim() ?? "";
    if (symptoms.length > 0 && this.relatedLimit > 0) {
      const [vector] = await this.embedder.embed([scrubPersonalData(symptoms)]);
      if (vector) {
        const hits = await this.store.search(vector, this.relatedLimit + known.length, this.embedder.model);
        for (const h of hits) {
          if (related.length >= this.relatedLimit) break;
          if (h.score < this.minScore || codes.includes(h.code)) continue;
          const entry = this.kb.lookup(h.code, opts);
          if (entry.known) related.push(entry);
        }
      }
    }
    return { known, related, unknownCodes };
  }
}
