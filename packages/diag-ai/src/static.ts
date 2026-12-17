import type { KnownDtc } from "@obda/dtc-kb";
import { type DiagnosisContext, type Draft, stricterDrive } from "./draft.js";
import { type Locale, UNKNOWN_CODE_CHECK, pick } from "./messages.js";
import type { DriveOk } from "./schema.js";
import { normalizeText } from "./text.js";

/*
 * The answer without a language model: built only from knowledge-base entries. Used offline (the app),
 * when no AI provider is configured, and whenever the model fails. Deterministic.
 */

const WEIGHT = { high: 3, medium: 2, low: 1 } as const;
/** Entries found only by symptom similarity count for less than the codes the car reported. */
const RELATED_FACTOR = 0.5;

function local(t: { mn: string; en?: string | undefined }, locale: Locale): string {
  return locale === "en" ? (t.en ?? t.mn) : t.mn;
}

export function staticSummary(ctx: DiagnosisContext): string {
  const { known, related, unknownCodes } = ctx.retrieval;
  const locale = ctx.request.locale;
  const parts: string[] = [];
  if (known.length > 0) {
    const list = known.map((e) => `${e.code} (${local(e.title, locale)})`).join("; ");
    parts.push(locale === "en" ? `Codes found: ${list}.` : `Илэрсэн код: ${list}.`);
  }
  if (unknownCodes.length > 0) {
    const list = unknownCodes.join(", ");
    parts.push(
      locale === "en"
        ? `No knowledge-base entry yet for: ${list}.`
        : `Мэдлэгийн санд одоогоор тайлбаргүй код: ${list}.`,
    );
  }
  if (known.length === 0 && related.length > 0) {
    const list = related.map((e) => e.code).join(", ");
    parts.push(
      locale === "en"
        ? `Based on the symptoms, these codes describe similar problems: ${list}.`
        : `Шинж тэмдэгт ойролцоо асуудлууд: ${list}.`,
    );
  }
  if (parts.length === 0) {
    parts.push(
      locale === "en"
        ? "Not enough information for a diagnosis. Read the fault codes and describe the symptoms."
        : "Оношлоход мэдээлэл хангалтгүй байна. Алдааны кодыг уншиж, шинж тэмдгээ тодорхой бичнэ үү.",
    );
  }
  return parts.join(" ");
}

export function buildStaticDraft(ctx: DiagnosisContext): Draft {
  const { known, related, unknownCodes } = ctx.retrieval;
  const locale = ctx.request.locale;
  const fromCodes = known.length > 0;
  const entries: { e: KnownDtc; factor: number }[] = fromCodes
    ? known.map((e) => ({ e, factor: 1 }))
    : related.map((e) => ({ e, factor: RELATED_FACTOR }));

  // Causes: identical texts from several codes are merged (they point at a shared cause).
  const causes = new Map<string, { text: string; weight: number; codes: string[]; titles: string[] }>();
  for (const { e, factor } of entries) {
    for (const c of e.common_causes) {
      const text = local(c.text, locale);
      const key = normalizeText(text);
      const cur = causes.get(key) ?? { text, weight: 0, codes: [], titles: [] };
      cur.weight += WEIGHT[c.likelihood] * factor;
      if (!cur.codes.includes(e.code)) {
        cur.codes.push(e.code);
        cur.titles.push(local(e.title, locale));
      }
      causes.set(key, cur);
    }
  }
  const totalWeight = [...causes.values()].reduce((s, c) => s + c.weight, 0);
  // Symptom-only matches are guesses: their probabilities add up to at most RELATED_FACTOR.
  const mass = fromCodes ? 1 : RELATED_FACTOR;
  const draftCauses = [...causes.values()].map((c) => ({
    text: c.text,
    probability: totalWeight > 0 ? (c.weight / totalWeight) * mass : 0,
    rationale: c.codes.map((code, i) => `${code}: ${c.titles[i] ?? ""}`).join("; "),
    source_ids: c.codes.map((code) => `dtc:${code}`),
  }));

  const checks: Draft["checks"] = [];
  for (const code of unknownCodes) {
    checks.push({
      step: pick(UNKNOWN_CODE_CHECK, locale).replace("{code}", code),
      difficulty: "easy",
      tools: [],
      source_ids: [],
    });
  }
  for (const { e } of entries) {
    for (const c of e.checks) {
      checks.push({
        step: local(c.step, locale),
        difficulty: c.difficulty,
        tools: [...c.tools],
        source_ids: [`dtc:${e.code}`],
      });
    }
  }

  let drive: DriveOk = fromCodes ? "yes" : "caution";
  for (const e of known) drive = stricterDrive(drive, e.drive_ok);

  return { mode: "kb_static", summary: staticSummary(ctx), causes: draftCauses, checks, drive_ok: drive };
}
