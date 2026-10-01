import { describeDtc, type DtcSystem } from "@obda/core";
import { dtcEntrySchema, type DtcEntry } from "./schema.js";
import { validateEntries } from "./validate.js";

export type KnownDtc = Omit<DtcEntry, "make_overrides"> & {
  known: true;
  /** Make whose overrides were applied, if any. */
  overriddenFor?: string;
};

export interface UnknownDtc {
  code: string;
  known: false;
  system: DtcSystem;
  scope: "sae" | "manufacturer";
}

export type DtcLookup = KnownDtc | UnknownDtc;

export interface DtcKb {
  readonly size: number;
  lookup(code: string, opts?: { make?: string }): DtcLookup;
}

/** Builds an in-memory knowledge base; throws if the content does not validate. */
export function createKb(entries: readonly unknown[]): DtcKb {
  const issues = validateEntries(entries);
  if (issues.length > 0) {
    throw new Error(`invalid DTC knowledge base: ${issues.map((i) => `${i.code}:${i.rule}`).join(", ")}`);
  }
  const byCode = new Map<string, DtcEntry>();
  for (const raw of entries) {
    const e = dtcEntrySchema.parse(raw);
    byCode.set(e.code, e);
  }
  return {
    size: byCode.size,
    lookup(code, opts = {}) {
      const upper = code.trim().toUpperCase();
      const info = describeDtc(upper); // throws RangeError for malformed codes
      const entry = byCode.get(upper);
      if (!entry) return { code: upper, known: false, system: info.system, scope: info.scope };
      const { make_overrides, ...base } = entry;
      const make = opts.make?.trim().toLowerCase();
      const override = make ? make_overrides?.[make] : undefined;
      if (!override || !make) return { ...base, known: true };
      // Only fields the override actually sets replace the base entry.
      const defined = Object.fromEntries(
        Object.entries(override).filter(([, v]) => v !== undefined),
      ) as Partial<Omit<DtcEntry, "make_overrides">>;
      return { ...base, ...defined, known: true, overriddenFor: make };
    },
  };
}
