import { DIFFICULTIES, LIKELIHOODS, dtcEntrySchema, type DtcEntry, type DtcOverride } from "./schema.js";

export interface ValidationIssue {
  code: string;
  rule:
    | "schema"
    | "duplicate_code"
    | "system_mismatch"
    | "causes_order"
    | "checks_order"
    | "critical_drive_ok"
    | "professional_required";
  message: string;
}

const SYSTEM_BY_LETTER: Record<string, DtcEntry["system"]> = {
  P: "powertrain",
  C: "chassis",
  B: "body",
  U: "network",
};

function isNonDecreasing(ranks: number[]): boolean {
  return ranks.every((r, i) => i === 0 || r >= (ranks[i - 1] as number));
}

type Content = Pick<DtcOverride, "severity" | "drive_ok" | "common_causes" | "checks">;

function contentIssues(code: string, c: Content, where: string): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (c.common_causes && !isNonDecreasing(c.common_causes.map((x) => LIKELIHOODS.indexOf(x.likelihood)))) {
    out.push({ code, rule: "causes_order", message: `${where}: causes must go from high to low likelihood` });
  }
  if (c.checks && !isNonDecreasing(c.checks.map((x) => DIFFICULTIES.indexOf(x.difficulty)))) {
    out.push({ code, rule: "checks_order", message: `${where}: checks must go from easy to hard` });
  }
  if (c.severity === 3 && c.drive_ok === "yes") {
    out.push({ code, rule: "critical_drive_ok", message: `${where}: severity 3 cannot be drive_ok: yes` });
  }
  return out;
}

/** Schema + content rules. Returns an empty list when everything is valid. */
export function validateEntries(entries: readonly unknown[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const parsed = dtcEntrySchema.safeParse(raw);
    const rawCode = (raw as { code?: unknown } | null)?.code;
    const code = typeof rawCode === "string" ? rawCode : "?";
    if (!parsed.success) {
      issues.push({
        code,
        rule: "schema",
        message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      continue;
    }
    const e = parsed.data;
    if (seen.has(e.code)) {
      issues.push({ code: e.code, rule: "duplicate_code", message: "code appears more than once" });
      continue;
    }
    seen.add(e.code);
    if (SYSTEM_BY_LETTER[e.code.charAt(0)] !== e.system) {
      issues.push({
        code: e.code,
        rule: "system_mismatch",
        message: `system ${e.system} does not match ${e.code}`,
      });
    }
    issues.push(...contentIssues(e.code, e, "entry"));
    for (const [make, o] of Object.entries(e.make_overrides ?? {})) {
      issues.push(
        ...contentIssues(
          e.code,
          { ...o, severity: o.severity ?? e.severity, drive_ok: o.drive_ok ?? e.drive_ok },
          `make_overrides.${make}`,
        ),
      );
    }
    if (e.safety_topic && e.professional_required !== true) {
      issues.push({
        code: e.code,
        rule: "professional_required",
        message: `safety topic ${e.safety_topic} requires professional_required: true (PLAN §6.4)`,
      });
    }
  }
  return issues;
}
