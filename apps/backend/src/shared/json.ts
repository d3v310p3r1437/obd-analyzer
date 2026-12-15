import type { JsonValue } from "../ports/records.js";

/** JSON text with object keys sorted, for content comparison (idempotent re-push detection). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(out, key, {
        value: sortKeys((value as Record<string, unknown>)[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

export interface JsonLimits {
  maxDepth: number;
  maxNodes: number;
  maxStringLength: number;
  maxKeyLength: number;
}

export const REPORT_CONTENT_LIMITS: JsonLimits = {
  maxDepth: 32,
  maxNodes: 50_000,
  maxStringLength: 20_000,
  maxKeyLength: 200,
};

/**
 * Checks that `value` is plain JSON within limits. Returns a problem description, or null if fine.
 * Keys "__proto__", "constructor" and "prototype" are refused outright.
 */
export function checkJson(value: unknown, limits: JsonLimits): string | null {
  let nodes = 0;
  const visit = (v: unknown, depth: number): string | null => {
    nodes += 1;
    if (nodes > limits.maxNodes) return "too many values";
    if (depth > limits.maxDepth) return "nested too deeply";
    if (v === null || typeof v === "boolean") return null;
    if (typeof v === "number") return Number.isFinite(v) ? null : "non-finite number";
    if (typeof v === "string") return v.length > limits.maxStringLength ? "string too long" : null;
    if (Array.isArray(v)) {
      for (const item of v) {
        const problem = visit(item, depth + 1);
        if (problem) return problem;
      }
      return null;
    }
    if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      for (const [key, child] of Object.entries(v)) {
        if (key.length > limits.maxKeyLength) return "key too long";
        if (key === "__proto__" || key === "constructor" || key === "prototype") return "reserved key";
        const problem = visit(child, depth + 1);
        if (problem) return problem;
      }
      return null;
    }
    return "not JSON";
  };
  return visit(value, 0);
}

export function isJsonValue(value: unknown): value is JsonValue {
  return (
    checkJson(value, {
      maxDepth: 64,
      maxNodes: Infinity,
      maxStringLength: Infinity,
      maxKeyLength: Infinity,
    }) === null
  );
}
