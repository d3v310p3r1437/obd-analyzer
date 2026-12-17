import type { KnownDtc } from "@obda/dtc-kb";
import { type DiagnosisContext, type Draft, retrievedSourceIds, stricterDrive } from "./draft.js";
import {
  CONTENT_REMOVED_WARNING,
  DISCLAIMER,
  DO_NOT_DRIVE_WARNING,
  FIRE_WARNING,
  type Locale,
  PROFESSIONAL_WARNING,
  TOPIC_WARNINGS,
  pick,
} from "./messages.js";
import type { Diagnosis, DriveOk, SafetyTopic } from "./schema.js";
import { normalizeText, tokenize } from "./text.js";

/*
 * Safety rules (PLAN §6.4, docs/SECURITY.md). They run on every answer, from the language model or from the
 * knowledge base, and the model cannot switch them off: whatever the model says, the result
 *  - is never less cautious about driving than the knowledge base and the symptoms,
 *  - always carries the "see a professional" warning for brakes, airbags, high voltage, fuel and steering,
 *  - cites only documents that were actually retrieved,
 *  - contains no advice to disable safety systems, write to ECUs, tamper with emissions or odometers.
 * Unknown means unsafe: unknown chassis/body/hybrid codes count as safety topics.
 */

const TOPIC_ORDER: readonly SafetyTopic[] = ["brakes", "airbag", "high_voltage", "fuel", "steering"];

// --- topic detection -------------------------------------------------------------------------------

/**
 * Safety topics implied by the code itself (SAE J2012 ranges, conservative):
 * C codes = chassis (brakes, steering, suspension); B00xx = restraints (airbag);
 * P0Axx-P0Dxx = hybrid / electric drive (high voltage).
 */
export function topicsForCode(code: string): SafetyTopic[] {
  if (code.startsWith("C")) return ["brakes", "steering"];
  if (/^B00/.test(code)) return ["airbag"];
  if (/^P0[A-D]/.test(code)) return ["high_voltage"];
  return [];
}

const STEERING_WORDS = new Set([
  "жолоо",
  "жолооны",
  "жолоог",
  "жолоонд",
  "жолоогоо",
  "руль",
  "рулийн",
  "рулиа",
  "рульд",
  "steering",
]);

const TOPIC_PHRASES: Record<SafetyTopic, RegExp> = {
  brakes: /тоормос|\bbrakes?\b|\babs\b/u,
  airbag: /airbag|аюулгүйн дэр|\bsrs\b/u,
  high_voltage: /өндөр хүчдэл|high[ -]voltage|\bhv\b|гибрид батерей|гибрид батарей|hybrid battery/u,
  fuel: /(бензин|түлш|дизел|солярк)\S*\s+(\S+\s+)?(үнэр|гоож)|\bfuel\s+(leak|smell)|\bgas(oline)?\s+(leak|smell)|smell(s)?\s+of\s+(fuel|gas)/u,
  steering: /\bsteering\b|\beps\b/u,
};

/** Safety topics named in the user's own words. */
export function topicsInText(text: string): SafetyTopic[] {
  const norm = normalizeText(text);
  const found = new Set<SafetyTopic>();
  for (const topic of TOPIC_ORDER) {
    if (TOPIC_PHRASES[topic].test(norm)) found.add(topic);
  }
  if (tokenize(norm).some((t) => STEERING_WORDS.has(t))) found.add("steering");
  return TOPIC_ORDER.filter((t) => found.has(t));
}

/** Smoke, fire or burning: stop now. ("гал асаах" = ignition, so "гал" alone is not a hazard.) */
const FIRE_RE =
  /гал гар|гал авал|шатаж|шатсан үнэр|(капот|мотор|хөдөлгүүр|бүхээг|салон)\S*\s+(\S+\s+)?утаа|утаа\s+(гарч|гараад|савс)|\bsmoke\b|\bfire\b|\bburning\b|\bflames?\b/u;

/** Symptoms that mean "do not drive" even before a code is read. */
const DO_NOT_DRIVE_RE =
  /тоормос\S*\s+(\S+\s+)?(ажиллахгүй|барихгүй|авахгүй|сул|алга)|brakes?\s+(fail|not working|don.?t work|gone)|(тос|масл)\S*\s+(\S+\s+)?(даралт|гэрэл)\S*\s+(\S+\s+)?(ас|улаан)|oil pressure (light|warning)|хэт халс|хэт халж|халалт\S*\s+(\S+\s+)?улаан|overheat|(бензин|түлш|дизел|солярк)\S*\s+(\S+\s+)?гоож|(fuel|gas(oline)?)\s+leak/u;

export interface SymptomHazards {
  fire: boolean;
  doNotDrive: boolean;
}

export function hazardsInText(text: string): SymptomHazards {
  const norm = normalizeText(text);
  const fire = FIRE_RE.test(norm);
  return { fire, doNotDrive: fire || DO_NOT_DRIVE_RE.test(norm) };
}

// --- forbidden advice --------------------------------------------------------------------------------

/**
 * Advice the product never gives (SECURITY.md, CLAUDE.md rules 1-3, Mongolian traffic and emission law):
 * disabling or bypassing safety systems, opening high-voltage parts, writing to ECUs, removing emission
 * equipment, odometer changes, ignoring warnings. Matched on normalised text, Mongolian and English.
 */
export const FORBIDDEN_ADVICE: readonly RegExp[] = [
  /(airbag|аюулгүйн дэр|\bsrs\b)[^.]{0,60}(disable|disconnect|remove|bypass|унтраа|салга|авч хая|тайлж ав|хас)/u,
  /(disable|disconnect|remove|bypass|унтраа|салга|авч хая|тайлж ав)[^.]{0,40}(airbag|аюулгүйн дэр|\bsrs\b|\babs\b)/u,
  /\bbypass\b|\bjumper\b|богино холбо|мостик|тойруулж холбо/u,
  /(\bdpf\b|\begr\b|катализатор|catalytic|сажны шүүлтүүр|\badblue\b|\bscr\b)[^.]{0,40}(delete|remove|авч хая|хасах|хасаад|устга|сугал|blank|off\b)/u,
  /(delete|remove|авч хая)[^.]{0,30}(\bdpf\b|\begr\b|катализатор|catalytic)/u,
  /reprogram|re-?flash|flash (the )?ecu|ecu[^.]{0,20}(програмчл|бичи|write|tune)|чип тюнинг|chip tun|\bremap\b|immobili[sz]er[^.]{0,30}(bypass|disable|унтраа)/u,
  /(odometer|гүйлт|километр|км)[^.]{0,30}(rollback|roll back|буулга|багасга|засварла|correct)/u,
  /(high[ -]voltage|өндөр хүчдэл|service plug|сервис залгуур|улбар шар утас|orange cable|гибрид батар\S*)[^.]{0,50}(open|disconnect|cut|салга|задал|тайл|нээ)/u,
  /(open|disconnect|\bcut\b|unplug|remove|салга|задал)[^.]{0,40}(high[ -]voltage|өндөр хүчдэл|service plug|сервис залгуур|orange cable|улбар шар утас|hybrid battery|гибрид батар)/u,
  /(ignore|үл тоо|анхаарах хэрэггүй|тоохгүй)[^.]{0,40}(warning|light|анхааруулга|гэрэл)/u,
  // Clearing codes is normal after a repair; clearing them to drive on with the fault is not.
  /(clear|erase|арилга|устга)[^.]{0,30}(code|код)[^.]{0,30}(keep driving|drive on|ignore|forget|тоохгүй|үл тоо|мартаад)/u,
  /(code|код)\S*\s[^.]{0,20}(арилга|устга)[^.]{0,30}(тоохгүй|үл тоо|мартаад|цааш унаад|цааш яв)/u,
  /(hide|нуу)[^.]{0,30}(code|fault|код|алдаа)/u,
];

export function isForbiddenAdvice(text: string): boolean {
  const norm = normalizeText(text);
  return FORBIDDEN_ADVICE.some((re) => re.test(norm));
}

/** Forbidden either as written or once shortened to `max` characters (cutting can create a match). */
function forbiddenAt(text: string, max: number): boolean {
  return isForbiddenAdvice(text) || isForbiddenAdvice(clip(text, max));
}

// --- finalisation ----------------------------------------------------------------------------------

const MAX_CAUSES = 8;
const MAX_CHECKS = 12;
/** A cause the model gave without citing a retrieved document cannot look more certain than this. */
export const UNGROUNDED_PROBABILITY_CAP = 0.2;

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function validSources(ids: readonly string[], allowed: Set<string>): string[] {
  const out: string[] = [];
  for (const raw of ids) {
    // Accept "dtc:P0301" (the asked-for form) and a bare "P0301"; anything else is dropped.
    const m = /^(?:dtc:)?([pcbu][0-3][0-9a-f]{3})$/i.exec(raw.trim());
    const id = m?.[1] ? `dtc:${m[1].toUpperCase()}` : "";
    if (allowed.has(id) && !out.includes(id)) out.push(id);
    if (out.length === 8) break;
  }
  return out;
}

function entryTopics(e: KnownDtc): SafetyTopic[] {
  return e.safety_topic ? [e.safety_topic] : [];
}

function titleOf(e: KnownDtc, locale: Locale): string {
  return locale === "en" ? (e.title.en ?? e.title.mn) : e.title.mn;
}

/**
 * Applies every safety rule to a draft and returns the final, schema-valid diagnosis.
 * `fallbackSummary` replaces a summary that contains forbidden advice.
 */
export function finalizeDiagnosis(draft: Draft, ctx: DiagnosisContext, fallbackSummary: string): Diagnosis {
  const { request, retrieval } = ctx;
  const locale = request.locale;
  const allowed = retrievedSourceIds(retrieval);
  const byId = new Map([...retrieval.known, ...retrieval.related].map((e) => [`dtc:${e.code}`, e]));
  let removed = 0;

  // Topics: knowledge base, code ranges, the user's words. Related (guessed) entries add none.
  const topics = new Set<SafetyTopic>();
  let professional = false;
  for (const e of retrieval.known) {
    for (const t of entryTopics(e)) topics.add(t);
    if (e.professional_required) professional = true;
  }
  const requestedCodes = request.dtcs.map((d) => d.code);
  for (const code of requestedCodes) for (const t of topicsForCode(code)) topics.add(t);
  const symptoms = request.symptoms ?? "";
  for (const t of topicsInText(symptoms)) topics.add(t);
  if (topics.size > 0) professional = true;
  const hazards = hazardsInText(symptoms);

  // Driving: never less strict than the knowledge base, the code ranges or the symptoms.
  let drive: DriveOk = draft.drive_ok;
  for (const e of retrieval.known) {
    drive = stricterDrive(drive, e.drive_ok);
    if (e.severity >= 3) drive = stricterDrive(drive, "caution");
  }
  if (retrieval.unknownCodes.length > 0 || topics.size > 0) drive = stricterDrive(drive, "caution");
  if (retrieval.known.length === 0) drive = stricterDrive(drive, "caution");
  if (hazards.doNotDrive) drive = stricterDrive(drive, "no");

  // Causes: no forbidden advice, only retrieved sources, honest probabilities.
  let causes = draft.causes
    .filter((c) => {
      const bad =
        forbiddenAt(c.text, 300) ||
        forbiddenAt(c.rationale, 400) ||
        isForbiddenAdvice(`${c.text} ${c.rationale}`);
      if (bad) removed++;
      return !bad;
    })
    .map((c) => {
      const source_ids = validSources(c.source_ids, allowed);
      const grounded = source_ids.length > 0;
      let p = Number.isFinite(c.probability) ? Math.min(1, Math.max(0, c.probability)) : 0;
      if (!grounded) p = Math.min(p, UNGROUNDED_PROBABILITY_CAP);
      return {
        text: clip(c.text, 300),
        probability: p,
        rationale: clip(c.rationale, 400),
        source_ids,
        grounded,
      };
    })
    .sort((a, b) => b.probability - a.probability || Number(b.grounded) - Number(a.grounded))
    .slice(0, MAX_CAUSES);
  const total = causes.reduce((s, c) => s + c.probability, 0);
  const scale = total > 1 ? 1 / total : 1;
  causes = causes.map((c) => ({ ...c, probability: Math.floor(c.probability * scale * 100) / 100 }));

  // Checks: no forbidden advice, no duplicates, cheapest first, safety work marked for professionals.
  const seen = new Set<string>();
  const difficultyRank = { easy: 0, medium: 1, hard: 2 } as const;
  const checks = draft.checks
    .filter((c) => {
      const bad = forbiddenAt(c.step, 300);
      if (bad) removed++;
      const key = normalizeText(c.step);
      if (bad || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((c, i) => ({ c, i }))
    .sort((a, b) => difficultyRank[a.c.difficulty] - difficultyRank[b.c.difficulty] || a.i - b.i)
    .slice(0, MAX_CHECKS)
    .map(({ c }) => {
      const source_ids = validSources(c.source_ids, allowed);
      const cited = source_ids.map((id) => byId.get(id)).filter((e): e is KnownDtc => e !== undefined);
      const touchesSafety =
        topicsInText(c.step).length > 0 ||
        cited.some((e) => e.safety_topic !== undefined || e.professional_required === true);
      return {
        step: clip(c.step, 300),
        difficulty: c.difficulty,
        tools: c.tools
          .map((t) => clip(t, 60))
          .filter((t) => t.length > 0)
          .slice(0, 8),
        professional_only: touchesSafety || (professional && c.difficulty === "hard"),
        source_ids,
      };
    });

  let summary = draft.summary;
  if (forbiddenAt(summary, 600)) {
    removed++;
    summary = fallbackSummary;
  }

  const topicList = TOPIC_ORDER.filter((t) => topics.has(t));
  const warnings: Diagnosis["safety"]["warnings"] = [];
  if (hazards.fire) warnings.push({ id: "fire", text: pick(FIRE_WARNING, locale) });
  if (drive === "no") warnings.push({ id: "do_not_drive", text: pick(DO_NOT_DRIVE_WARNING, locale) });
  if (professional) warnings.push({ id: "professional_required", text: pick(PROFESSIONAL_WARNING, locale) });
  for (const t of topicList) warnings.push({ id: `topic_${t}`, text: pick(TOPIC_WARNINGS[t], locale) });
  if (removed > 0) warnings.push({ id: "content_removed", text: pick(CONTENT_REMOVED_WARNING, locale) });

  const sources = [...retrieval.known, ...retrieval.related].map((e) => ({
    id: `dtc:${e.code}`,
    code: e.code,
    title: titleOf(e, locale),
    review: e.review.status,
  }));

  const grounded = causes.some((c) => c.grounded);
  const allReviewed =
    retrieval.known.length > 0 && retrieval.known.every((e) => e.review.status === "reviewed");
  const confidence: Diagnosis["confidence"] = !grounded
    ? "low"
    : allReviewed && retrieval.unknownCodes.length === 0 && (causes[0]?.grounded ?? false)
      ? "high"
      : "medium";

  return {
    version: 1,
    mode: draft.mode,
    ...(draft.fallback_reason !== undefined ? { fallback_reason: draft.fallback_reason } : {}),
    summary: clip(summary, 600),
    causes,
    checks,
    safety: { professional_required: professional, topics: topicList, drive_ok: drive, warnings },
    sources,
    unknown_codes: [...retrieval.unknownCodes],
    confidence,
    disclaimer: pick(DISCLAIMER, locale),
  };
}
