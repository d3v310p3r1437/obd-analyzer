import { DTC_CODE_RE, SAFETY_TOPICS } from "@obda/dtc-kb";
import { z } from "zod";

// --- request ---------------------------------------------------------------------------------------

export const MAX_DTCS = 32;
export const MAX_SYMPTOMS_CHARS = 1000;

const dtcInput = z.strictObject({
  code: z
    .string()
    .trim()
    .transform((c) => c.toUpperCase())
    .pipe(z.string().regex(DTC_CODE_RE, "DTC like P0301")),
  status: z.enum(["stored", "pending", "permanent"]).optional(),
});

const pidValue = z.strictObject({
  /** Human-readable name or PID id, e.g. "RPM" or "0C". */
  name: z.string().trim().min(1).max(64),
  value: z.number().finite(),
  unit: z.string().trim().max(16).optional(),
});

const vehicle = z.strictObject({
  make: z.string().trim().min(1).max(40).optional(),
  model: z.string().trim().min(1).max(60).optional(),
  year: z.number().int().min(1980).max(2100).optional(),
  fuel: z.enum(["gasoline", "diesel", "hybrid", "electric", "lpg", "other"]).optional(),
  odometer_km: z.number().int().min(0).max(3_000_000).optional(),
});

/**
 * What the app sends for a diagnosis (PLAN §6.4): DTCs, freeze frame, recent live data, the vehicle
 * (never the VIN) and the user's own description of the symptoms.
 */
export const diagnosisRequestSchema = z
  .strictObject({
    dtcs: z.array(dtcInput).max(MAX_DTCS).default([]),
    freeze_frame: z.array(pidValue).max(64).optional(),
    live_data: z.array(pidValue).max(64).optional(),
    vehicle: vehicle.optional(),
    symptoms: z.string().max(MAX_SYMPTOMS_CHARS).optional(),
    locale: z.enum(["mn", "en"]).default("mn"),
  })
  .refine((r) => r.dtcs.length > 0 || (r.symptoms !== undefined && r.symptoms.trim().length > 0), {
    message: "give at least one DTC or a symptom description",
  });

export type DiagnosisRequest = z.output<typeof diagnosisRequestSchema>;
export type DiagnosisRequestInput = z.input<typeof diagnosisRequestSchema>;

// --- response --------------------------------------------------------------------------------------

export const DRIVE_OK = ["yes", "caution", "no"] as const;
export type DriveOk = (typeof DRIVE_OK)[number];
export const DIFFICULTY = ["easy", "medium", "hard"] as const;

export const safetyTopicSchema = z.enum(SAFETY_TOPICS);
export type SafetyTopic = z.infer<typeof safetyTopicSchema>;

const sourceId = z.string().regex(/^dtc:[PCBU][0-3][0-9A-F]{3}$/);

export const diagnosisSchema = z.strictObject({
  version: z.literal(1),
  /** "ai": the language model wrote the text; "kb_static": built from the knowledge base only. */
  mode: z.enum(["ai", "kb_static"]),
  /** Why an AI answer was not used. Absent when mode is "ai". */
  fallback_reason: z
    .enum(["no_provider", "provider_error", "timeout", "invalid_output", "refused"])
    .optional(),
  summary: z.string().min(1).max(600),
  causes: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(300),
        /** 0..1. Causes are sorted by it; the sum never exceeds 1. */
        probability: z.number().min(0).max(1),
        rationale: z.string().max(400),
        source_ids: z.array(sourceId).max(8),
        /** True when at least one cited source was actually retrieved for this request. */
        grounded: z.boolean(),
      }),
    )
    .max(8),
  checks: z
    .array(
      z.strictObject({
        step: z.string().min(1).max(300),
        difficulty: z.enum(DIFFICULTY),
        tools: z.array(z.string().min(1).max(60)).max(8),
        /** Leave this step to a professional mechanic (safety system or specialist work). */
        professional_only: z.boolean(),
        source_ids: z.array(sourceId).max(8),
      }),
    )
    .max(12),
  safety: z.strictObject({
    professional_required: z.boolean(),
    topics: z.array(safetyTopicSchema),
    drive_ok: z.enum(DRIVE_OK),
    warnings: z.array(z.strictObject({ id: z.string().min(1), text: z.string().min(1) })),
  }),
  sources: z.array(
    z.strictObject({
      id: sourceId,
      code: z.string(),
      title: z.string(),
      review: z.enum(["draft", "reviewed"]),
    }),
  ),
  /** Requested codes the knowledge base does not describe yet. */
  unknown_codes: z.array(z.string()),
  confidence: z.enum(["low", "medium", "high"]),
  disclaimer: z.string().min(1),
});

export type Diagnosis = z.infer<typeof diagnosisSchema>;

// --- what the language model returns ---------------------------------------------------------------

/**
 * The model's draft, before the safety rules. Checked strictly; numbers are clamped and lists trimmed
 * afterwards. Anything the model says about safety is only an input: the rules in safety.ts decide.
 */
export const llmDraftSchema = z.strictObject({
  summary: z.string().min(1).max(2000),
  causes: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(1000),
        probability: z.number(),
        rationale: z.string().max(2000),
        source_ids: z.array(z.string().max(32)).max(20),
      }),
    )
    .max(20),
  checks: z
    .array(
      z.strictObject({
        step: z.string().min(1).max(1000),
        difficulty: z.enum(DIFFICULTY),
        tools: z.array(z.string().max(200)).max(20),
        source_ids: z.array(z.string().max(32)).max(20),
      }),
    )
    .max(30),
  drive_ok: z.enum(DRIVE_OK),
  safety_notes: z.array(z.string().max(1000)).max(10),
});

export type LlmDraft = z.infer<typeof llmDraftSchema>;

const str = { type: "string" } as const;
const strArray = { type: "array", items: str } as const;

/**
 * JSON Schema sent to the model for structured output. Hand-written to stay inside the subset that
 * structured outputs accept (no numeric ranges or array bounds; those are enforced by `llmDraftSchema`).
 * A test checks it lists exactly the fields of `llmDraftSchema`.
 */
export const LLM_DRAFT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "causes", "checks", "drive_ok", "safety_notes"],
  properties: {
    summary: str,
    causes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "probability", "rationale", "source_ids"],
        properties: { text: str, probability: { type: "number" }, rationale: str, source_ids: strArray },
      },
    },
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["step", "difficulty", "tools", "source_ids"],
        properties: {
          step: str,
          difficulty: { type: "string", enum: [...DIFFICULTY] },
          tools: strArray,
          source_ids: strArray,
        },
      },
    },
    drive_ok: { type: "string", enum: [...DRIVE_OK] },
    safety_notes: strArray,
  },
} as const;
