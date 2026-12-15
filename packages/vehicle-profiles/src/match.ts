// Profile matching by VIN WMI and Mode 09 CALID prefix. Never logs or returns the VIN (CLAUDE.md rule 6).

import type { VehicleProfile } from "./schema.js";

export type MatchRule = "vin_wmi" | "calid_prefix";

export interface MatchDetail {
  rule: MatchRule;
  /** The profile pattern that matched (a WMI or a CALID prefix) — never the VIN itself. */
  pattern: string;
}

export interface ProfileMatch<P> {
  profile: P;
  /** Rules that matched, CALID first (more specific than a manufacturer-wide WMI). */
  matches: MatchDetail[];
}

export interface MatchInput {
  vin?: string | null | undefined;
  /** One or more CALIDs (Mode 09 PID 04 returns one per calibration). */
  calid?: string | readonly string[] | null | undefined;
}

const VIN17_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

/** WMI of a 17-character VIN, or undefined (e.g. a JDM chassis number has no WMI). */
function wmiOf(vin: string | null | undefined): string | undefined {
  if (!vin) return undefined;
  const v = vin.trim().toUpperCase();
  return VIN17_RE.test(v) ? v.slice(0, 3) : undefined;
}

function calidsOf(calid: MatchInput["calid"]): string[] {
  if (calid === null || calid === undefined) return [];
  const list: readonly string[] = typeof calid === "string" ? [calid] : calid;
  return list.map((c) => c.trim().toUpperCase()).filter((c) => c !== "");
}

function longestPrefix(prefixes: readonly string[], calids: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const prefix of prefixes) {
    const p = prefix.toUpperCase();
    if (calids.some((c) => c.startsWith(p)) && (best === undefined || prefix.length > best.length)) {
      best = prefix;
    }
  }
  return best;
}

/**
 * Candidate profiles for a vehicle. Ordering: both rules > CALID only > WMI only; ties by longer
 * CALID prefix, then profile id. A VIN that is not a valid 17-character VIN is ignored.
 */
export function matchProfile<P extends Pick<VehicleProfile, "id" | "match">>(
  profiles: readonly P[],
  input: MatchInput,
): ProfileMatch<P>[] {
  const wmi = wmiOf(input.vin);
  const calids = calidsOf(input.calid);
  const out: ProfileMatch<P>[] = [];
  for (const profile of profiles) {
    const matches: MatchDetail[] = [];
    const prefix = calids.length > 0 ? longestPrefix(profile.match.calid_prefix, calids) : undefined;
    if (prefix !== undefined) matches.push({ rule: "calid_prefix", pattern: prefix });
    if (wmi !== undefined && profile.match.vin_wmi.includes(wmi))
      matches.push({ rule: "vin_wmi", pattern: wmi });
    if (matches.length > 0) out.push({ profile, matches });
  }
  const score = (m: ProfileMatch<P>): number =>
    m.matches.reduce((s, d) => s + (d.rule === "calid_prefix" ? 2 : 1), 0);
  const prefixLen = (m: ProfileMatch<P>): number =>
    m.matches.find((d) => d.rule === "calid_prefix")?.pattern.length ?? 0;
  return out.sort(
    (a, b) => score(b) - score(a) || prefixLen(b) - prefixLen(a) || a.profile.id.localeCompare(b.profile.id),
  );
}
