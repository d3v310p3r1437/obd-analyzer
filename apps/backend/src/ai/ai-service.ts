import { DTC_CODE_RE, type DtcLookup } from "@obda/dtc-kb";
import { type Diagnosis, type DiagnosisRequest, DiagnosisService, type LlmClient } from "@obda/diag-ai";
import { z } from "zod";
import type { RateLimiter } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { tooManyRequests } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

export interface AiPolicy {
  /** Time limit for one model call; the KB answer is returned after it. */
  timeoutMs: number;
  /** Per-user limit on AI diagnoses (each one may cost a model call). */
  maxRequestsPerUserPerHour: number;
}

export interface AiServiceDeps {
  kbEntries: readonly unknown[];
  kbVersion: string;
  /** Absent: answers come from the knowledge base only. */
  llm?: LlmClient;
  limiter: RateLimiter;
  clock: Clock;
  logger: Logger;
  policy: AiPolicy;
}

export const kbLookupParamsSchema = z.strictObject({
  code: z
    .string()
    .trim()
    .transform((c) => c.toUpperCase())
    .pipe(z.string().regex(DTC_CODE_RE)),
  make: z.string().trim().min(1).max(40).optional(),
});

const HOUR = 60 * 60 * 1000;

/**
 * AI diagnosis assistant (PLAN §6.4) behind the API: per-user rate limit, then `@obda/diag-ai`
 * (retrieval, model, safety rules). Logs only counts, mode and timing: never the symptoms, codes or VIN.
 */
export class AiService {
  private readonly diagnosis: DiagnosisService;

  constructor(private readonly deps: AiServiceDeps) {
    this.diagnosis = new DiagnosisService({
      kbEntries: deps.kbEntries,
      kbVersion: deps.kbVersion,
      llmTimeoutMs: deps.policy.timeoutMs,
      ...(deps.llm ? { llm: deps.llm } : {}),
    });
  }

  get provider(): string {
    return this.diagnosis.providerName;
  }

  get kbSize(): number {
    return this.diagnosis.kb.size;
  }

  async diagnose(userId: string, request: DiagnosisRequest): Promise<Diagnosis> {
    const limit = await this.deps.limiter.hit(
      `ai:user:${userId}`,
      this.deps.policy.maxRequestsPerUserPerHour,
      HOUR,
    );
    if (!limit.allowed) throw tooManyRequests(limit.retryAfterMs / 1000);
    const started = this.deps.clock.now();
    const { diagnosis, trace } = await this.diagnosis.diagnose(request);
    this.deps.logger.info("ai diagnosis", {
      provider: this.provider,
      mode: trace.mode,
      fallback: trace.fallbackReason ?? null,
      codes: trace.codes,
      unknownCodes: trace.unknownCodes,
      related: trace.related,
      llmMs: trace.llmMs,
      totalMs: this.deps.clock.now() - started,
    });
    return diagnosis;
  }

  /** One KB entry (make overrides applied), or `{ known: false }` with what the code itself says. */
  lookup(params: z.output<typeof kbLookupParamsSchema>): DtcLookup {
    return this.diagnosis.kb.lookup(params.code, params.make === undefined ? {} : { make: params.make });
  }
}
