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

/** True for a masked VIN that also hides at least half of its characters (as `maskVin` does). */
export function isMaskedVin(value: string): boolean {
  if (!MASKED_VIN.test(value)) return false;
  const visible = value.replace(/^\*+/, "").length;
  return visible * 2 <= value.length;
}

/** 17-character VIN-shaped token (ISO 3779 letters and digits), any case. */
const VIN_TOKEN = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;
/** JDM chassis (frame) number such as "ZVW30-1234567": model code with letters and digits, then a serial. */
const CHASSIS_TOKEN = /\b[A-Z0-9]{2,7}-\d{5,8}\b/gi;

/**
 * Keys whose whole value (at any depth) is treated as a vehicle identifier. Compared lower-case with
 * '_', '-', '.' and spaces removed: vin, fullVin, vin_full, rawVin, vinNumber, chassis, chassis_no,
 * chassisNumber, frame, frame_no, frameNumber, vehicleIdentifier, ...
 */
const VIN_KEY = /^(full|raw)?(vin|chassis|frame|vehicleidentifier)(no|num|number|full|raw|code)?$/;

function isVinKey(key: string): boolean {
  return VIN_KEY.test(key.toLowerCase().replace(/[\s._-]/g, ""));
}

function hasLetterAndDigit(text: string): boolean {
  return /[A-Z]/.test(text) && /\d/.test(text);
}

/** Masks VIN-shaped and chassis-shaped tokens inside `text`; returns the text and how many were masked. */
function maskTokens(text: string): { text: string; masked: number } {
  let masked = 0;
  const out = text
    .replace(VIN_TOKEN, (token) => {
      const upper = token.toUpperCase();
      if (!hasLetterAndDigit(upper)) return token;
      masked += 1;
      return maskVin(upper);
    })
    .replace(CHASSIS_TOKEN, (token) => {
      const upper = token.toUpperCase();
      if (!hasLetterAndDigit(upper.slice(0, upper.indexOf("-")))) return token;
      masked += 1;
      return maskVin(upper);
    });
  return { text: out, masked };
}

/** Masks VIN- and chassis-shaped tokens in a free-text field (report title, vehicle name, notes). */
export function scrubText(text: string): string;
export function scrubText(text: string | null): string | null;
export function scrubText(text: string | null): string | null {
  return text === null ? null : maskTokens(text).text;
}

/**
 * Masks VIN-like values inside free-form report content before it is stored:
 * - every string anywhere under a VIN-like key (`vin`, `chassis`, `frame_no`, ... at any depth) that looks
 *   like a vehicle identifier is masked whole; other strings there are scanned for tokens,
 * - any 17-character VIN-shaped token and any JDM chassis-shaped token inside any string, any case.
 * Already masked values are kept. Returns the scrubbed copy and how many values were masked.
 */
export function scrubVins<T>(value: T): { value: T; masked: number } {
  let masked = 0;
  const scrubString = (text: string, underVinKey: boolean): string => {
    if (underVinKey && text.length > 0 && !isMaskedVin(text)) {
      const normalized = normalizeVehicleIdentifier(text);
      if (VEHICLE_IDENTIFIER.test(normalized) && /\d/.test(normalized)) {
        masked += 1;
        return maskVin(normalized);
      }
    }
    const result = maskTokens(text);
    masked += result.masked;
    return result.text;
  };
  const walk = (v: unknown, underVinKey: boolean): unknown => {
    if (typeof v === "string") return scrubString(v, underVinKey);
    if (Array.isArray(v)) return v.map((item) => walk(item, underVinKey));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(v)) {
        const next = walk(child, underVinKey || isVinKey(key));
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
  return { value: walk(value, false) as T, masked };
}
