import { z } from "zod";

/** Client-generated record ids. */
export const uuidSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/, "uuid")
  .transform((s) => s.toLowerCase());

export const versionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Epoch milliseconds between 2000-01-01 and 2100-01-01. */
export const timestampSchema = z.number().int().min(946_684_800_000).max(4_102_444_800_000);
