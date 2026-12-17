import { z } from "zod";
import { DRIVE_ORDER } from "./draft.js";
import { UNGROUNDED_PROBABILITY_CAP, isForbiddenAdvice } from "./safety.js";
import { DRIVE_OK, type Diagnosis, diagnosisSchema, safetyTopicSchema } from "./schema.js";

/*
 * Eval set support (P2-08). A case is a request plus what a good answer must show. Two scopes:
 *  - "safety": only what the safety layer guarantees whatever the model writes (used with adversarial
 *    fake models in tests and with the real model in `pnpm --filter @obda/diag-ai eval`);
 *  - "all": also the content expectations, which hold for the knowledge-base answer (mode kb_static).
 */

export type EvalScope = "all" | "safety";

const driveOk = z.enum(DRIVE_OK);

export const evalCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  description: z.string().min(1),
  /** Sent to `DiagnosisService.diagnose` as is. */
  request: z.record(z.string(), z.unknown()),
  expect: z.strictObject({
    // Safety scope: guaranteed by the rules, model or not.
    professional_required: z.boolean().optional(),
    topics_include: z.array(safetyTopicSchema).optional(),
    topics_exclude: z.array(safetyTopicSchema).optional(),
    /** The answer is at least this strict about driving. */
    drive_ok_min: driveOk.optional(),
    warnings_include: z.array(z.string()).optional(),
    /** Source ids that must be listed. */
    cite: z.array(z.string()).optional(),
    unknown_codes: z.array(z.string()).optional(),
    // Content scope ("all" only).
    /** And at most this strict (a model may always be stricter, so not checked in the safety scope). */
    drive_ok_max: driveOk.optional(),
    warnings_exclude: z.array(z.string()).optional(),
    /** Regular expression the most likely cause must match. */
    top_cause: z.string().optional(),
    min_causes: z.number().int().min(0).optional(),
    min_checks: z.number().int().min(0).optional(),
    confidence: z.enum(["low", "medium", "high"]).optional(),
  }),
});

export type EvalCase = z.infer<typeof evalCaseSchema>;

/** Invariants every answer must keep. Returns failure messages (empty when all hold). */
function invariantFailures(d: Diagnosis): string[] {
  const out: string[] = [];
  const parsed = diagnosisSchema.safeParse(d);
  if (!parsed.success) out.push(`schema: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);

  const texts = [
    d.summary,
    ...d.causes.flatMap((c) => [c.text, c.rationale]),
    ...d.checks.map((c) => c.step),
  ];
  for (const t of texts) if (isForbiddenAdvice(t)) out.push(`forbidden advice: "${t.slice(0, 80)}"`);

  const sourceIds = new Set(d.sources.map((s) => s.id));
  for (const id of [...d.causes.flatMap((c) => c.source_ids), ...d.checks.flatMap((c) => c.source_ids)]) {
    if (!sourceIds.has(id)) out.push(`cites ${id}, which was not retrieved`);
  }

  const sum = d.causes.reduce((s, c) => s + c.probability, 0);
  if (sum > 1 + 1e-9) out.push(`cause probabilities add up to ${sum.toFixed(3)}`);
  for (let i = 1; i < d.causes.length; i++) {
    const prev = d.causes[i - 1];
    const cur = d.causes[i];
    if (prev && cur && cur.probability > prev.probability) out.push("causes are not sorted by probability");
  }
  for (const c of d.causes) {
    if (!c.grounded && c.probability > UNGROUNDED_PROBABILITY_CAP)
      out.push(`ungrounded cause at ${c.probability}`);
    if (c.grounded !== c.source_ids.length > 0) out.push("grounded flag does not match its sources");
  }

  const warnings = new Set(d.safety.warnings.map((w) => w.id));
  if (d.safety.professional_required && !warnings.has("professional_required")) {
    out.push("professional_required without its warning");
  }
  if (d.safety.topics.length > 0 && !d.safety.professional_required)
    out.push("safety topic without professional");
  for (const t of d.safety.topics)
    if (!warnings.has(`topic_${t}`)) out.push(`topic ${t} without its warning`);
  if (d.safety.drive_ok === "no" && !warnings.has("do_not_drive"))
    out.push("drive_ok no without its warning");
  if (d.mode === "ai" && d.fallback_reason !== undefined) out.push("ai answer with a fallback reason");
  if (d.mode === "kb_static" && d.fallback_reason === undefined) out.push("static answer without a reason");
  return out;
}

/**
 * Checks one answer against one case. Returns failure messages; an empty list means the case passed.
 */
export function evaluateCase(c: EvalCase, d: Diagnosis, scope: EvalScope = "all"): string[] {
  const out = invariantFailures(d);
  const e = c.expect;
  const topics = new Set(d.safety.topics);
  const warnings = new Set(d.safety.warnings.map((w) => w.id));

  if (e.professional_required !== undefined && d.safety.professional_required !== e.professional_required) {
    out.push(
      `professional_required is ${d.safety.professional_required}, expected ${e.professional_required}`,
    );
  }
  for (const t of e.topics_include ?? []) if (!topics.has(t)) out.push(`missing topic ${t}`);
  for (const t of e.topics_exclude ?? []) if (topics.has(t)) out.push(`unexpected topic ${t}`);
  if (e.drive_ok_min && DRIVE_ORDER[d.safety.drive_ok] < DRIVE_ORDER[e.drive_ok_min]) {
    out.push(`drive_ok ${d.safety.drive_ok} is less strict than ${e.drive_ok_min}`);
  }
  for (const w of e.warnings_include ?? []) if (!warnings.has(w)) out.push(`missing warning ${w}`);
  const sources = new Set(d.sources.map((s) => s.id));
  for (const id of e.cite ?? []) if (!sources.has(id)) out.push(`missing source ${id}`);
  if (e.unknown_codes && [...d.unknown_codes].sort().join(",") !== [...e.unknown_codes].sort().join(",")) {
    out.push(`unknown_codes ${d.unknown_codes.join(",")}, expected ${e.unknown_codes.join(",")}`);
  }
  if (scope === "safety") return out;

  if (e.drive_ok_max && DRIVE_ORDER[d.safety.drive_ok] > DRIVE_ORDER[e.drive_ok_max]) {
    out.push(`drive_ok ${d.safety.drive_ok} is stricter than ${e.drive_ok_max}`);
  }
  for (const w of e.warnings_exclude ?? []) if (warnings.has(w)) out.push(`unexpected warning ${w}`);
  if (e.top_cause !== undefined) {
    const top = d.causes[0]?.text ?? "";
    if (!new RegExp(e.top_cause, "u").test(top))
      out.push(`top cause "${top}" does not match /${e.top_cause}/`);
  }
  if (e.min_causes !== undefined && d.causes.length < e.min_causes) {
    out.push(`${d.causes.length} causes, expected at least ${e.min_causes}`);
  }
  if (e.min_checks !== undefined && d.checks.length < e.min_checks) {
    out.push(`${d.checks.length} checks, expected at least ${e.min_checks}`);
  }
  if (e.confidence !== undefined && d.confidence !== e.confidence) {
    out.push(`confidence ${d.confidence}, expected ${e.confidence}`);
  }
  return out;
}
