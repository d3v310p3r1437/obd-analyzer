// Build output for the app: one JSON bundle with every validated profile (dist/vehicle-profiles.json).

import { z } from "zod";
import { vehicleProfileSchema, type VehicleProfile } from "./schema.js";
import { validateProfiles } from "./validate.js";

export interface ProfileBundle {
  version: string;
  count: number;
  profiles: VehicleProfile[];
}

const bundleSchema = z.strictObject({
  version: z.string(),
  count: z.number().int().min(0),
  profiles: z.array(z.unknown()),
});

function assertValid(profiles: readonly unknown[]): void {
  const issues = validateProfiles(profiles);
  if (issues.length > 0) {
    throw new Error(
      `invalid vehicle profiles: ${issues.map((i) => `${i.profile} [${i.rule}] ${i.message}`).join("; ")}`,
    );
  }
}

/** Validates (throws on any issue) and serialises profiles sorted by id, with defaults filled in. */
export function buildProfilesJson(profiles: readonly unknown[], version: string): string {
  assertValid(profiles);
  const list = profiles.map((p) => vehicleProfileSchema.parse(p)).sort((a, b) => a.id.localeCompare(b.id));
  const bundle: ProfileBundle = { version, count: list.length, profiles: list };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/** Parses a bundle produced by `buildProfilesJson` (external data: always re-validated). */
export function parseProfileBundle(json: unknown): ProfileBundle {
  const bundle = bundleSchema.parse(json);
  if (bundle.count !== bundle.profiles.length) {
    throw new Error(`bundle count ${bundle.count} does not match ${bundle.profiles.length} profiles`);
  }
  assertValid(bundle.profiles);
  return {
    version: bundle.version,
    count: bundle.count,
    profiles: bundle.profiles.map((p) => vehicleProfileSchema.parse(p)),
  };
}
