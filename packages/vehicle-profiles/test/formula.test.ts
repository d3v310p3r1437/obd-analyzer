import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FormulaError,
  MAX_FORMULA_DEPTH,
  MAX_FORMULA_LENGTH,
  evaluateFormula,
  formulaBytesNeeded,
  isSafeFormula,
  parseFormula,
} from "../src/formula.js";

describe("formula parser", () => {
  const evals: [string, number[], number][] = [
    ["(A*256+B)/4", [0x1a, 0xf8], 1726],
    ["A-40", [130], 90],
    ["A+B*2", [1, 2], 5],
    ["(A+B)*2", [1, 2], 6],
    ["A-B-C", [10, 3, 2], 5],
    ["A/B/2", [16, 4], 2],
    ["-A+40", [10], 30],
    ["--A", [7], 7],
    ["+A", [7], 7],
    ["A*0.5 - 64", [200], 36],
    ["((A*256+B)*256+C)*256+D", [1, 2, 3, 4], 0x01020304],
    ["100*A/255", [255], 100],
    ["(A × 256 + B) ÷ 4 − 1", [0x1a, 0xf8], 1725],
    ["42", [], 42],
  ];

  for (const [src, bytes, want] of evals) {
    it(`evaluates ${src}`, () => {
      expect(evaluateFormula(src, bytes)).toBe(want);
      expect(isSafeFormula(src)).toBe(true);
    });
  }

  const unsafe = [
    "",
    "   ",
    "eval(A)",
    "process.exit(1)",
    "constructor",
    "__proto__",
    "A;B",
    "A,B",
    "A**2",
    "A%2",
    "A^2",
    "E",
    "a",
    "AB",
    "A1",
    "1e3",
    "1.2.3",
    "0x10",
    "(A",
    "A)",
    "()",
    "A B",
    "A+",
    "*A",
    "Math.max(A,B)",
    "A`",
    "A=1",
  ];
  for (const src of unsafe) {
    it(`rejects ${JSON.stringify(src)}`, () => {
      expect(isSafeFormula(src)).toBe(false);
      expect(() => parseFormula(src)).toThrow(FormulaError);
    });
  }

  it("limits length and nesting", () => {
    expect(isSafeFormula(`A${"+1".repeat(MAX_FORMULA_LENGTH)}`)).toBe(false);
    expect(isSafeFormula(`${"(".repeat(MAX_FORMULA_DEPTH + 1)}A${")".repeat(MAX_FORMULA_DEPTH + 1)}`)).toBe(
      false,
    );
    expect(isSafeFormula(`${"-".repeat(MAX_FORMULA_DEPTH + 1)}A`)).toBe(false);
    expect(isSafeFormula(`${"(".repeat(10)}A${")".repeat(10)}`)).toBe(true);
  });

  it("reports how many bytes a formula reads", () => {
    expect(formulaBytesNeeded(parseFormula("42"))).toBe(0);
    expect(formulaBytesNeeded(parseFormula("A-40"))).toBe(1);
    expect(formulaBytesNeeded(parseFormula("(A*256+B)/4"))).toBe(2);
    expect(formulaBytesNeeded(parseFormula("-D"))).toBe(4);
  });

  it("throws RangeError for a missing byte or a non-finite result", () => {
    expect(() => evaluateFormula("A*256+B", [1])).toThrow(RangeError);
    expect(() => evaluateFormula("A/B", [1, 0])).toThrow(RangeError);
    expect(() => evaluateFormula("(A-A)/(B-B)", [1, 1])).toThrow(RangeError);
  });

  it("rejects a division by zero hidden inside a larger expression", () => {
    expect(() => evaluateFormula("1/(A/B)", [5, 0])).toThrow(RangeError);
    expect(() => evaluateFormula("A/(1/(B-B))", [5, 1])).toThrow(RangeError);
    expect(() => evaluateFormula("(A/B)*0", [5, 0])).toThrow(RangeError);
    expect(evaluateFormula("1/(A/B)", [5, 2])).toBe(0.4);
  });

  it("accepts a parsed AST", () => {
    const ast = parseFormula("A*2");
    expect(evaluateFormula(ast, [21])).toBe(42);
  });

  it("never evaluates code (no eval / Function in the implementation)", () => {
    const src = readFileSync(new URL("../src/formula.ts", import.meta.url), "utf8");
    expect(/\beval\s*\(|\bFunction\s*\(/.test(src)).toBe(false);
  });
});
