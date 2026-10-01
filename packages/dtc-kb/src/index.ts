export const PACKAGE_NAME = "@obda/dtc-kb";

export {
  DIFFICULTIES,
  DTC_CODE_RE,
  LIKELIHOODS,
  SAFETY_TOPICS,
  dtcEntrySchema,
  type DtcEntry,
  type DtcEntryInput,
  type DtcOverride,
  type LocalizedText,
} from "./schema.js";
export { validateEntries, type ValidationIssue } from "./validate.js";
export { createKb, type DtcKb, type DtcLookup, type KnownDtc, type UnknownDtc } from "./kb.js";
export { buildKbJson, buildKbSql } from "./build.js";
