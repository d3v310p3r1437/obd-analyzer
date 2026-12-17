export const PACKAGE_NAME = "@obda/diag-ai";

export {
  DIFFICULTY,
  DRIVE_OK,
  LLM_DRAFT_JSON_SCHEMA,
  MAX_DTCS,
  MAX_SYMPTOMS_CHARS,
  diagnosisRequestSchema,
  diagnosisSchema,
  llmDraftSchema,
  safetyTopicSchema,
  type Diagnosis,
  type DiagnosisRequest,
  type DiagnosisRequestInput,
  type DriveOk,
  type LlmDraft,
  type SafetyTopic,
} from "./schema.js";
export { type DiagnosisContext, type Draft, type RetrievalResult, stricterDrive } from "./draft.js";
export {
  HASH_EMBEDDING_DIMENSIONS,
  HashingEmbedder,
  cosineSimilarity,
  l2Normalize,
  type Embedder,
} from "./embedding.js";
export {
  MemoryVectorStore,
  documentId,
  entryToDocument,
  indexKnowledgeBase,
  type IndexMeta,
  type KbDocument,
  type VectorHit,
  type VectorStore,
} from "./vector-store.js";
export {
  PGVECTOR_DIMENSIONS,
  PGVECTOR_MIGRATION_SQL,
  PgVectorStore,
  toVectorLiteral,
  type SqlClient,
  type SqlTransactionalClient,
} from "./pgvector.js";
export { Retriever, type RetrieverOptions } from "./retrieval.js";
export { buildStaticDraft, staticSummary } from "./static.js";
export {
  FORBIDDEN_ADVICE,
  UNGROUNDED_PROBABILITY_CAP,
  finalizeDiagnosis,
  hazardsInText,
  isForbiddenAdvice,
  topicsForCode,
  topicsInText,
} from "./safety.js";
export { SYSTEM_PROMPT, buildUserMessage } from "./prompt.js";
export { LlmAbortedError, type LlmClient, type LlmCompletion, type LlmRequest } from "./llm.js";
export { DiagnosisService, type DiagnosisServiceOptions, type DiagnosisTrace } from "./service.js";
export { evaluateCase, evalCaseSchema, type EvalCase, type EvalScope } from "./eval.js";
export { cleanUserText, normalizeText, scrubPersonalData, tokenize } from "./text.js";
