// Canonical JSON for signing (command-protocol.md §4): keys sorted, no whitespace.
//
// To stay byte-identical across TS, Python and C implementations the accepted value domain is
// deliberately narrow: null, booleans, safe integers (no floats, no -0), strings without lone
// surrogates, arrays, and plain objects whose keys are ASCII [A-Za-z0-9_] (so UTF-16 and byte
// order sorting agree). String escaping is exactly JSON.stringify's: `"` `\` \b \f \n \r \t,
// other U+0000–U+001F as \u00xx, everything else raw UTF-8.

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

const KEY_RE = /^[A-Za-z0-9_]{1,64}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function encode(value: unknown, path: string, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
        throw new CanonicalJsonError(`${path}: only safe integers are allowed, got ${value}`);
      }
      return String(value);
    case "string":
      if (LONE_SURROGATE_RE.test(value)) throw new CanonicalJsonError(`${path}: lone surrogate in string`);
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(`${path}: unsupported type ${typeof value}`);
  }
  if (seen.has(value)) throw new CanonicalJsonError(`${path}: cycle`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((v, i) => encode(v, `${path}[${i}]`, seen)).join(",")}]`;
    }
    if (!isPlainObject(value)) throw new CanonicalJsonError(`${path}: only plain objects are allowed`);
    const keys = Object.keys(value).sort();
    const members = keys.map((k) => {
      if (!KEY_RE.test(k)) throw new CanonicalJsonError(`${path}: invalid key ${JSON.stringify(k)}`);
      return `${JSON.stringify(k)}:${encode(value[k], `${path}.${k}`, seen)}`;
    });
    return `{${members.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return encode(value, "$", new Set());
}
