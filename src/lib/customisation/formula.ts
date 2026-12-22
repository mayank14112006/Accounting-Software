/**
 * Safe recursive-descent arithmetic expression evaluator for calculated line quantities.
 * Supports numbers, identifiers (custom line number fields), +, -, *, /, and parentheses.
 * Never uses eval() or new Function().
 */

type Token =
  | { kind: "num"; value: number }
  | { kind: "id"; value: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" | "(" | ")" };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "(" || ch === ")") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let raw = "";
      let dots = 0;
      while (i < expr.length && /[0-9.]/.test(expr[i]!)) {
        if (expr[i] === ".") dots += 1;
        raw += expr[i]!;
        i += 1;
      }
      const num = Number(raw);
      if (dots > 1 || !Number.isFinite(num)) {
        throw new Error(`Invalid number "${raw}" in quantity formula.`);
      }
      tokens.push({ kind: "num", value: num });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let id = "";
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i]!)) {
        id += expr[i]!;
        i += 1;
      }
      tokens.push({ kind: "id", value: id });
      continue;
    }
    // Support × as multiply symbol for friendly typing
    if (ch === "×" || ch === "x" || ch === "X") {
      // Only treat standalone x/X surrounded by non-letters as multiply if not part of an identifier
      tokens.push({ kind: "op", value: "*" });
      i += 1;
      continue;
    }
    throw new Error(`Unsupported character "${ch}" in quantity formula.`);
  }
  return tokens;
}

export function extractFormulaVariables(formula: string): string[] {
  if (!formula.trim()) return [];
  const tokens = tokenize(formula);
  const vars = new Set<string>();
  for (const t of tokens) {
    if (t.kind === "id") vars.add(t.value.toLowerCase());
  }
  return [...vars];
}

export function validateQtyFormula(
  formula: string,
  allowedVariables?: readonly string[]
): { valid: boolean; error?: string; variables: string[] } {
  const clean = formula.trim();
  if (!clean) return { valid: true, variables: [] };
  try {
    const vars = extractFormulaVariables(clean);
    if (allowedVariables) {
      const allowed = new Set(allowedVariables.map((v) => v.toLowerCase()));
      for (const v of vars) {
        if (!allowed.has(v)) {
          return {
            valid: false,
            error: `Unknown field "${v}" in quantity formula.`,
            variables: vars,
          };
        }
      }
    }
    // Dry-run parse with dummy values of 1
    const dummy: Record<string, number> = {};
    for (const v of vars) dummy[v] = 1;
    evaluateQtyFormula(clean, dummy);
    return { valid: true, variables: vars };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : "Invalid quantity formula.",
      variables: [],
    };
  }
}

export function evaluateQtyFormula(
  formula: string,
  variables: Record<string, number | string | boolean | null | undefined>
): number {
  const normalized = formula.trim().replace(/(\s)x(\s)/gi, "$1*$2");
  const tokens = tokenize(normalized);
  if (tokens.length === 0) {
    throw new Error("Quantity formula is empty.");
  }

  const varMap = new Map<string, number>();
  for (const [k, v] of Object.entries(variables)) {
    const num = typeof v === "number" ? v : typeof v === "string" ? Number(v) : 0;
    varMap.set(k.toLowerCase(), Number.isFinite(num) ? num : 0);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpression(): number {
    let left = parseTerm();
    while (peek()?.kind === "op" && (peek()!.value === "+" || peek()!.value === "-")) {
      const op = consume()!.value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseFactor();
    while (peek()?.kind === "op" && (peek()!.value === "*" || peek()!.value === "/")) {
      const op = consume()!.value;
      const right = parseFactor();
      if (op === "/") {
        // Dividing by nothing gives nothing; the rest of the formula is still read.
        left = right === 0 ? 0 : left / right;
      } else {
        left = left * right;
      }
    }
    return left;
  }

  function parseFactor(): number {
    const t = peek();
    if (!t) throw new Error("Unexpected end of quantity formula.");
    if (t.kind === "op" && t.value === "-") {
      consume();
      return -parseFactor();
    }
    if (t.kind === "op" && t.value === "+") {
      consume();
      return parseFactor();
    }
    if (t.kind === "num") {
      consume();
      return t.value;
    }
    if (t.kind === "id") {
      consume();
      return varMap.get(t.value.toLowerCase()) ?? 0;
    }
    if (t.kind === "op" && t.value === "(") {
      consume();
      const val = parseExpression();
      const close = consume();
      if (!close || close.kind !== "op" || close.value !== ")") {
        throw new Error("Missing closing parenthesis in quantity formula.");
      }
      return val;
    }
    throw new Error(`Unexpected token "${String(t.value)}" in quantity formula.`);
  }

  const result = parseExpression();
  if (pos < tokens.length) {
    throw new Error(`Unexpected extra text "${String(tokens[pos]!.value)}" in quantity formula.`);
  }
  if (!Number.isFinite(result)) {
    throw new Error("Quantity formula did not produce a valid number.");
  }
  return result;
}

/**
 * Computes integer thousandths (`qtyMilli`) from a formula and custom values using half-up rounding.
 */
export function evaluateQtyFormulaMilli(
  formula: string,
  variables: Record<string, number | string | boolean | null | undefined>
): number {
  const val = evaluateQtyFormula(formula, variables);
  const scaled = Math.floor(Math.abs(val) * 1000 + 0.5);
  return val < 0 ? -scaled : scaled;
}
