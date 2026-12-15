// Safe arithmetic formulas for signal decoding (docs/specs/vehicle-profile.md).
// Grammar (hand-written recursive descent — never eval/new Function):
//   expr    := term (("+" | "-") term)*
//   term    := unary (("*" | "/") unary)*
//   unary   := ("+" | "-") unary | primary
//   primary := number | "A" | "B" | "C" | "D" | "(" expr ")"
// A..D are the payload bytes starting at the decode offset. "×", "÷" and "−" are accepted as aliases.

export const FORMULA_VARS = ["A", "B", "C", "D"] as const;
export type FormulaVar = (typeof FORMULA_VARS)[number];
export type FormulaOp = "+" | "-" | "*" | "/";

export type FormulaNode =
  | { kind: "num"; value: number }
  | { kind: "var"; name: FormulaVar; index: number }
  | { kind: "neg"; operand: FormulaNode }
  | { kind: "bin"; op: FormulaOp; left: FormulaNode; right: FormulaNode };

export const MAX_FORMULA_LENGTH = 200;
export const MAX_FORMULA_DEPTH = 32;

export class FormulaError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(`${message} (at ${position})`);
    this.name = "FormulaError";
  }
}

type Token =
  | { kind: "num"; value: number; pos: number }
  | { kind: "var"; name: FormulaVar; index: number; pos: number }
  | { kind: "op"; op: FormulaOp; pos: number }
  | { kind: "lparen"; pos: number }
  | { kind: "rparen"; pos: number };

const OP_ALIASES: Record<string, FormulaOp> = {
  "+": "+",
  "-": "-",
  "−": "-",
  "*": "*",
  "×": "*",
  "/": "/",
  "÷": "/",
};

const NUMBER_RE = /^[0-9]+(?:\.[0-9]+)?/;

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    const op = Object.hasOwn(OP_ALIASES, ch) ? OP_ALIASES[ch] : undefined;
    if (op !== undefined) {
      tokens.push({ kind: "op", op, pos: i });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", pos: i });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", pos: i });
      i++;
      continue;
    }
    const varIndex = (FORMULA_VARS as readonly string[]).indexOf(ch);
    if (varIndex >= 0) {
      const next = src.charAt(i + 1);
      if (/[A-Za-z0-9_]/.test(next)) throw new FormulaError(`unknown identifier starting with "${ch}"`, i);
      tokens.push({ kind: "var", name: FORMULA_VARS[varIndex] as FormulaVar, index: varIndex, pos: i });
      i++;
      continue;
    }
    const num = NUMBER_RE.exec(src.slice(i));
    if (num) {
      const text = num[0];
      if (/[A-Za-z_.]/.test(src.charAt(i + text.length))) throw new FormulaError("malformed number", i);
      tokens.push({ kind: "num", value: Number(text), pos: i });
      i += text.length;
      continue;
    }
    throw new FormulaError(`unexpected character "${ch}"`, i);
  }
  return tokens;
}

class Parser {
  private i = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly end: number,
  ) {}

  parse(): FormulaNode {
    const node = this.expr(0);
    const extra = this.tokens[this.i];
    if (extra) throw new FormulaError("unexpected token", extra.pos);
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.i];
  }

  private enter(depth: number, pos: number): number {
    if (depth >= MAX_FORMULA_DEPTH) throw new FormulaError("formula is nested too deeply", pos);
    return depth + 1;
  }

  private expr(depth: number): FormulaNode {
    let left = this.term(depth);
    for (let t = this.peek(); t?.kind === "op" && (t.op === "+" || t.op === "-"); t = this.peek()) {
      this.i++;
      left = { kind: "bin", op: t.op, left, right: this.term(depth) };
    }
    return left;
  }

  private term(depth: number): FormulaNode {
    let left = this.unary(depth);
    for (let t = this.peek(); t?.kind === "op" && (t.op === "*" || t.op === "/"); t = this.peek()) {
      this.i++;
      left = { kind: "bin", op: t.op, left, right: this.unary(depth) };
    }
    return left;
  }

  private unary(depth: number): FormulaNode {
    const t = this.peek();
    if (t?.kind === "op" && (t.op === "+" || t.op === "-")) {
      this.i++;
      const operand = this.unary(this.enter(depth, t.pos));
      return t.op === "-" ? { kind: "neg", operand } : operand;
    }
    return this.primary(depth);
  }

  private primary(depth: number): FormulaNode {
    const t = this.peek();
    if (!t) throw new FormulaError("unexpected end of formula", this.end);
    this.i++;
    switch (t.kind) {
      case "num":
        return { kind: "num", value: t.value };
      case "var":
        return { kind: "var", name: t.name, index: t.index };
      case "lparen": {
        const inner = this.expr(this.enter(depth, t.pos));
        const close = this.peek();
        if (close?.kind !== "rparen") throw new FormulaError('missing ")"', close?.pos ?? this.end);
        this.i++;
        return inner;
      }
      default:
        throw new FormulaError("unexpected token", t.pos);
    }
  }
}

/** Parses a formula into an AST. Throws `FormulaError` for anything outside the safe grammar. */
export function parseFormula(src: string): FormulaNode {
  if (src.length > MAX_FORMULA_LENGTH) {
    throw new FormulaError(`formula is longer than ${MAX_FORMULA_LENGTH} characters`, MAX_FORMULA_LENGTH);
  }
  const tokens = tokenize(src);
  if (tokens.length === 0) throw new FormulaError("empty formula", 0);
  return new Parser(tokens, src.length).parse();
}

export function isSafeFormula(src: string): boolean {
  try {
    parseFormula(src);
    return true;
  } catch (e) {
    if (e instanceof FormulaError) return false;
    throw e;
  }
}

/** Number of payload bytes the formula reads (highest variable index + 1; 0 for a constant). */
export function formulaBytesNeeded(node: FormulaNode): number {
  switch (node.kind) {
    case "num":
      return 0;
    case "var":
      return node.index + 1;
    case "neg":
      return formulaBytesNeeded(node.operand);
    case "bin":
      return Math.max(formulaBytesNeeded(node.left), formulaBytesNeeded(node.right));
  }
}

const NOT_FINITE = "formula result is not a finite number";

function evalNode(node: FormulaNode, bytes: ArrayLike<number>): number {
  switch (node.kind) {
    case "num":
      return node.value;
    case "var": {
      const v = node.index < bytes.length ? bytes[node.index] : undefined;
      if (v === undefined) throw new RangeError(`formula variable ${node.name} has no byte`);
      return v;
    }
    case "neg":
      return -evalNode(node.operand, bytes);
    case "bin":
      return finite(applyOp(node.op, evalNode(node.left, bytes), evalNode(node.right, bytes)));
  }
}

function applyOp(op: FormulaOp, l: number, r: number): number {
  switch (op) {
    case "+":
      return l + r;
    case "-":
      return l - r;
    case "*":
      return l * r;
    case "/":
      return l / r;
  }
}

/**
 * Every intermediate result must be finite: otherwise `1/(A/B)` with B = 0 would turn ∞ back into 0
 * and hide the division by zero.
 */
function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError(NOT_FINITE);
  return value;
}

/**
 * Evaluates a formula (source text or parsed AST). `bytes[0]` is A, `bytes[1]` is B and so on.
 * Throws `RangeError` when a used variable has no byte or any intermediate or final result is not finite
 * (e.g. ÷ 0).
 */
export function evaluateFormula(formula: string | FormulaNode, bytes: ArrayLike<number>): number {
  const node = typeof formula === "string" ? parseFormula(formula) : formula;
  return finite(evalNode(node, bytes));
}
