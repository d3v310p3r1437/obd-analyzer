import { z } from "zod";

// Content schema for DTC knowledge-base entries (docs/PLAN.md §6.3).
// Licensing: content is written in our own words; `sources` records where facts were checked.

const text = z.strictObject({
  mn: z.string().trim().min(1),
  en: z.string().trim().min(1).optional(),
});

export const LIKELIHOODS = ["high", "medium", "low"] as const;
export const DIFFICULTIES = ["easy", "medium", "hard"] as const;

const cause = z.strictObject({
  text,
  likelihood: z.enum(LIKELIHOODS),
});

const check = z.strictObject({
  step: text,
  difficulty: z.enum(DIFFICULTIES),
  /** Tools needed, in Mongolian (e.g. "мультиметр"). Empty = no special tools. */
  tools: z.array(z.string().trim().min(1)),
});

/** 0 = information, 1 = low, 2 = medium (fix soon), 3 = critical (stop / do not drive far). */
const severity = z.number().int().min(0).max(3);

/** "yes" = safe to drive normally; "caution" = drive gently/short distances; "no" = do not drive. */
const driveOk = z.enum(["yes", "caution", "no"]);

/** Topics where PLAN §6.4 requires the "see a professional mechanic" warning. */
export const SAFETY_TOPICS = ["brakes", "airbag", "high_voltage", "fuel", "steering"] as const;

const override = z.strictObject({
  title: text.optional(),
  description: text.optional(),
  severity: severity.optional(),
  drive_ok: driveOk.optional(),
  professional_required: z.boolean().optional(),
  common_causes: z.array(cause).min(1).optional(),
  checks: z.array(check).min(1).optional(),
});

const source = z.strictObject({
  title: z.string().trim().min(1),
  url: z.url().optional(),
  note: z.string().optional(),
});

const review = z
  .strictObject({
    status: z.enum(["draft", "reviewed"]),
    reviewer: z.string().trim().min(1).optional(),
    date: z.iso.date().optional(),
  })
  .refine((r) => r.status === "draft" || (r.reviewer !== undefined && r.date !== undefined), {
    message: "reviewed entries need reviewer and date",
  });

export const DTC_CODE_RE = /^[PCBU][0-3][0-9A-F]{3}$/;

export const dtcEntrySchema = z.strictObject({
  code: z.string().regex(DTC_CODE_RE),
  system: z.enum(["powertrain", "chassis", "body", "network"]),
  title: text,
  description: text,
  severity,
  drive_ok: driveOk,
  safety_topic: z.enum(SAFETY_TOPICS).optional(),
  professional_required: z.boolean().optional(),
  /** Ordered from most to least likely. */
  common_causes: z.array(cause).min(1),
  /** Ordered from cheapest/easiest to hardest. */
  checks: z.array(check).min(1),
  /** Keyed by lower-case make, e.g. "toyota". */
  make_overrides: z.record(z.string().regex(/^[a-z0-9_-]+$/), override).optional(),
  sources: z.array(source).min(1),
  review,
});

export type DtcEntry = z.infer<typeof dtcEntrySchema>;
export type DtcEntryInput = z.input<typeof dtcEntrySchema>;
export type DtcOverride = z.infer<typeof override>;
export type LocalizedText = z.infer<typeof text>;
