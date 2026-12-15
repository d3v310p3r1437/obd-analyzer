import { maskVin } from "@obda/core";
import { keyedHash } from "./crypto.js";

/** ISO 3779 VIN: 17 characters, no I, O or Q. */
const VIN17 = /^[A-HJ-NPR-Z0-9]{17}$/;

/**
 * Vehicle identifier as entered: a 17-character VIN, or a JDM chassis (frame) number such as
 * "ZVW30-1234567" for cars that have no 17-character VIN.
 */
export const VEHICLE_IDENTIFIER = /^[A-Z0-9][A-Z0-9-]{3,19}$/;

export function normalizeVehicleIdentifier(raw: string): string {
  return raw.trim().replace(/\s+/g, "").toUpperCase();
}

export function isVin17(id: string): boolean {
  return VIN17.test(id);
}

export interface VinFields {
  vinHash: string;
  vinMasked: string;
  vinValid17: boolean;
}

/**
 * The only form in which a VIN is stored (SECURITY.md §6): a keyed hash for matching and a mask that keeps
 * the last 6 characters (same rule as the app's `maskVin`). The full identifier is dropped here.
 */
export function protectVin(identifier: string, vinKey: Uint8Array): VinFields {
  const normalized = normalizeVehicleIdentifier(identifier);
  return {
    vinHash: keyedHash(vinKey, "vin", normalized),
    vinMasked: maskVin(normalized),
    vinValid17: isVin17(normalized),
  };
}

/** A masked VIN as produced by `maskVin`: at least one '*' and at most 6 visible characters. */
export const MASKED_VIN = /^\*{1,20}[A-Z0-9-]{0,6}$/;

const VIN_TOKEN = /\b[A-HJ-NPR-Z0-9]{17}\b/g;
const VIN_KEYS = new Set(["vin", "fullvin", "full_vin", "vinfull", "vin_full"]);

/**
 * Masks VIN-like values inside free-form report content before it is stored:
 * - any string value under a key named like "vin" (and `vin.full`),
 * - any 17-character VIN-shaped token (letters and digits) inside any string.
 * Returns the scrubbed copy and how many values were masked.
 */
export function scrubVins<T>(value: T): { value: T; masked: number } {
  let masked = 0;
  const maskToken = (text: string) =>
    text.replace(VIN_TOKEN, (token) => {
      if (!/[A-Z]/.test(token) || !/\d/.test(token)) return token;
      masked += 1;
      return maskVin(token);
    });
  const walk = (v: unknown, parentKey: string | null): unknown => {
    if (typeof v === "string") return maskToken(v);
    if (Array.isArray(v)) return v.map((item) => walk(item, parentKey));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(v)) {
        const lower = key.toLowerCase();
        const vinKey = VIN_KEYS.has(lower) || (parentKey === "vin" && lower === "full");
        let next: unknown;
        if (vinKey && typeof child === "string" && child.length > 0 && !MASKED_VIN.test(child)) {
          masked += 1;
          next = maskVin(normalizeVehicleIdentifier(child));
        } else {
          next = walk(child, lower);
        }
        // defineProperty: a "__proto__" key from JSON.parse stays a plain data property.
        Object.defineProperty(out, key, {
          value: next,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return v;
  };
  return { value: walk(value, null) as T, masked };
}
