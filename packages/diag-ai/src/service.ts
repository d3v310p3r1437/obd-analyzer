import { createKb, type DtcKb } from "@obda/dtc-kb";
import type { DiagnosisContext, Draft } from "./draft.js";
import { type Embedder, HashingEmbedder } from "./embedding.js";
import { type LlmClient, LlmAbortedError } from "./llm.js";
import { SYSTEM_PROMPT, buildUserMessage } from "./prompt.js";
import { Retriever, type RetrieverOptions } from "./retrieval.js";
import { finalizeDiagnosis } from "./safety.js";
import {
  type Diagnosis,
  LLM_DRAFT_JSON_SCHEMA,
  diagnosisRequestSchema,
  diagnosisSchema,
  llmDraftSchema,
} from "./schema.js";
import { buildStaticDraft, staticSummary } from "./static.js";
import { MemoryVectorStore, type VectorStore, indexKnowledgeBase } from "./vector-store.js";

export interface DiagnosisServiceOptions {
  /** Raw KB entries (validated here). */
  kbEntries: readonly unknown[];
  /** Changes whenever the KB content changes; the vector index is rebuilt for a new version. */
  kbVersion: string;
  embedder?: Embedder;
  store?: VectorStore;
  /** Without one, answers come from the knowledge base only (mode "kb_static"). */
  llm?: LlmClient;
  /** Time limit for one model call. Default 60 s. */
  llmTimeoutMs?: number;
  retriever?: RetrieverOptions;
}

/** What happened inside one call, for logs and metrics. Contains no user text. */
export interface DiagnosisTrace {
  mode: Diagnosis["mode"];
  fallbackReason: Diagnosis["fallback_reason"];
  codes: number;
  unknownCodes: number;
  related: number;
  /** Duration of the model call, null when no model was asked. */
  llmMs: number | null;
}

/**
 * The AI diagnosis assistant (PLAN §6.4): validate the request, retrieve KB knowledge, ask the model for a
 * JSON answer (if a model is configured), then apply the safety rules. Any model failure falls back to the
 * knowledge-base answer, so the caller always gets a valid `Diagnosis`.
 */
export class DiagnosisService {
  readonly kb: DtcKb;
  private readonly entries: readonly unknown[];
  private readonly kbVersion: string;
  private readonly embedder: Embedder;
  private readonly store: VectorStore;
  private readonly llm: LlmClient | undefined;
  private readonly llmTimeoutMs: number;
  private readonly retriever: Retriever;
  private indexing: Promise<void> | null = null;

  constructor(options: DiagnosisServiceOptions) {
    this.kb = createKb(options.kbEntries);
    this.entries = options.kbEntries;
    this.kbVersion = options.kbVersion;
    this.embedder = options.embedder ?? new HashingEmbedder();
    this.store = options.store ?? new MemoryVectorStore();
    this.llm = options.llm;
    this.llmTimeoutMs = options.llmTimeoutMs ?? 60_000;
    this.retriever = new Retriever(this.kb, this.embedder, this.store, options.retriever);
  }

  get providerName(): string {
    return this.llm?.name ?? "none";
  }

  /** Builds the vector index once (or again after a failure). Safe to call many times. */
  ready(): Promise<void> {
    this.indexing ??= indexKnowledgeBase(this.entries, this.kbVersion, this.embedder, this.store).then(
      () => undefined,
      (err: unknown) => {
        this.indexing = null;
        throw err;
      },
    );
    return this.indexing;
  }

  /**
   * Validates `input` with zod (throws `ZodError` on bad input) and returns a schema-valid diagnosis.
   */
  async diagnose(input: unknown): Promise<{ diagnosis: Diagnosis; trace: DiagnosisTrace }> {
    const request = diagnosisRequestSchema.parse(input);
    await this.ready();
    const retrieval = await this.retriever.retrieve(request);
    const ctx: DiagnosisContext = { request, retrieval };
    const fallbackSummary = staticSummary(ctx);

    let draft: Draft;
    let llmMs: number | null = null;
    if (!this.llm) {
      draft = { ...buildStaticDraft(ctx), fallback_reason: "no_provider" };
    } else {
      const started = Date.now();
      draft = await this.askModel(this.llm, ctx);
      llmMs = Date.now() - started;
    }

    const diagnosis = diagnosisSchema.parse(finalizeDiagnosis(draft, ctx, fallbackSummary));
    return {
      diagnosis,
      trace: {
        mode: diagnosis.mode,
        fallbackReason: diagnosis.fallback_reason,
        codes: request.dtcs.length,
        unknownCodes: retrieval.unknownCodes.length,
        related: retrieval.related.length,
        llmMs,
      },
    };
  }

  private async askModel(llm: LlmClient, ctx: DiagnosisContext): Promise<Draft> {
    const fallback = (reason: NonNullable<Draft["fallback_reason"]>): Draft => ({
      ...buildStaticDraft(ctx),
      fallback_reason: reason,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.llmTimeoutMs);
    let text: string;
    try {
      const completion = await llm.complete({
        system: SYSTEM_PROMPT,
        user: buildUserMessage(ctx),
        jsonSchema: LLM_DRAFT_JSON_SCHEMA,
        signal: controller.signal,
      });
      if (completion.kind === "refused") return fallback("refused");
      text = completion.text;
    } catch (err) {
      return fallback(
        err instanceof LlmAbortedError || controller.signal.aborted ? "timeout" : "provider_error",
      );
    } finally {
      clearTimeout(timer);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return fallback("invalid_output");
    }
    const parsed = llmDraftSchema.safeParse(json);
    if (!parsed.success) return fallback("invalid_output");
    const d = parsed.data;
    return {
      mode: "ai",
      summary: d.summary,
      causes: d.causes.map((c) => ({ ...c })),
      checks: d.checks.map((c) => ({ ...c, tools: [...c.tools] })),
      drive_ok: d.drive_ok,
    };
  }
}
