// What the AI diagnosis screen shows, as plain data (the screen only renders it). Pure.

import { topicsForCode, type Diagnosis, type DriveOk, type SafetyTopic } from "@obda/diag-ai";
import type { DiagnosisOutcome } from "./clients";

const TOPIC_ORDER: readonly SafetyTopic[] = ["brakes", "airbag", "high_voltage", "fuel", "steering"];

export interface DiagnosisView {
  summary: string;
  /** "ai": a language model wrote the text; "kb_static": the knowledge base only. */
  mode: Diagnosis["mode"];
  source: DiagnosisOutcome["source"];
  /** i18n key of a notice about how the answer was produced, or null. */
  noticeKey: string | null;
  driveOk: DriveOk;
  /**
   * The mandatory "see a professional mechanic" banner. Shown whenever the server says so, any safety
   * topic is present, any check is professional-only, or a sent code is a safety-system code by itself.
   */
  professional: { required: boolean; topics: SafetyTopic[] };
  warnings: { id: string; text: string }[];
  causes: { text: string; percent: number; rationale: string; grounded: boolean }[];
  checks: {
    step: string;
    difficulty: "easy" | "medium" | "hard";
    tools: string[];
    professionalOnly: boolean;
  }[];
  sources: { id: string; code: string; title: string; draft: boolean }[];
  unknownCodes: string[];
  confidence: Diagnosis["confidence"];
  disclaimer: string;
}

/** Shown under every answer, in addition to the answer's own disclaimer (i18n key). */
export const APP_DISCLAIMER_KEY = "ai.disclaimer";

function noticeKey(outcome: DiagnosisOutcome): string | null {
  if (outcome.source === "offline" && outcome.remoteError !== null) {
    return `ai.notice.remoteFailed.${outcome.remoteError}`;
  }
  if (outcome.source === "remote" && outcome.diagnosis.fallback_reason !== undefined) {
    return `ai.notice.serverFallback.${outcome.diagnosis.fallback_reason}`;
  }
  return outcome.source === "offline" ? "ai.notice.offline" : null;
}

export function buildDiagnosisView(outcome: DiagnosisOutcome, sentCodes: readonly string[]): DiagnosisView {
  const d = outcome.diagnosis;
  const topics = new Set<SafetyTopic>(d.safety.topics);
  for (const code of sentCodes) for (const t of topicsForCode(code)) topics.add(t);
  const orderedTopics = TOPIC_ORDER.filter((t) => topics.has(t));
  const required =
    d.safety.professional_required || orderedTopics.length > 0 || d.checks.some((c) => c.professional_only);

  return {
    summary: d.summary,
    mode: d.mode,
    source: outcome.source,
    noticeKey: noticeKey(outcome),
    driveOk: d.safety.drive_ok,
    professional: { required, topics: orderedTopics },
    warnings: d.safety.warnings.map((w) => ({ id: w.id, text: w.text })),
    causes: [...d.causes]
      .sort((a, b) => b.probability - a.probability)
      .map((c) => ({
        text: c.text,
        percent: Math.round(Math.min(1, Math.max(0, c.probability)) * 100),
        rationale: c.rationale,
        grounded: c.grounded,
      })),
    checks: d.checks.map((c) => ({
      step: c.step,
      difficulty: c.difficulty,
      tools: [...c.tools],
      professionalOnly: c.professional_only,
    })),
    sources: d.sources.map((s) => ({ id: s.id, code: s.code, title: s.title, draft: s.review === "draft" })),
    unknownCodes: [...d.unknown_codes],
    confidence: d.confidence,
    disclaimer: d.disclaimer,
  };
}
