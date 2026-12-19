// "5 minutes ago" without a date library: the unit and value; the screen picks the i18n text.

export type AgeUnit = "now" | "minutes" | "hours" | "days";

export interface Age {
  unit: AgeUnit;
  value: number;
}

/** Time since `at`. Times in the future (clock skew) count as "now". */
export function ageOf(at: number, now: number): Age {
  const ms = now - at;
  if (ms < 60_000) return { unit: "now", value: 0 };
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return { unit: "minutes", value: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return { unit: "hours", value: hours };
  return { unit: "days", value: Math.floor(hours / 24) };
}
