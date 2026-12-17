import type { KnownDtc } from "@obda/dtc-kb";
import type { DiagnosisRequest, DriveOk } from "./schema.js";

/**
 * A diagnosis before the safety rules run. Built either from the knowledge base alone (static.ts) or from
 * the language model's answer (service.ts). Nothing in a draft is trusted: safety.ts checks all of it.
 */
export interface Draft {
  mode: "ai" | "kb_static";
  fallback_reason?: "no_provider" | "provider_error" | "timeout" | "invalid_output" | "refused";
  summary: string;
  causes: { text: string; probability: number; rationale: string; source_ids: string[] }[];
  checks: { step: string; difficulty: "easy" | "medium" | "hard"; tools: string[]; source_ids: string[] }[];
  drive_ok: DriveOk;
}

/** What retrieval found for one request. */
export interface RetrievalResult {
  /** KB entries for the requested codes (make overrides applied), in request order. */
  known: KnownDtc[];
  /** KB entries similar to the symptom text, excluding `known`. Lower trust: a guess, not a reading. */
  related: KnownDtc[];
  /** Requested codes the KB does not describe. */
  unknownCodes: string[];
}

export interface DiagnosisContext {
  request: DiagnosisRequest;
  retrieval: RetrievalResult;
}

/** Source ids that may be cited in an answer: exactly the documents retrieved for this request. */
export function retrievedSourceIds(r: RetrievalResult): Set<string> {
  return new Set([...r.known, ...r.related].map((e) => `dtc:${e.code}`));
}

export const DRIVE_ORDER: Record<DriveOk, number> = { yes: 0, caution: 1, no: 2 };

/** The more restrictive of two drive recommendations. */
export function stricterDrive(a: DriveOk, b: DriveOk): DriveOk {
  return DRIVE_ORDER[a] >= DRIVE_ORDER[b] ? a : b;
}
