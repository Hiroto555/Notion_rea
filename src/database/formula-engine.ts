import { rendererUiStorage } from "../shared/renderer-ui-storage";
import type { Property, RecordProjection } from "../shared/types";
import { recordTitle, recordValue } from "./database-ui";

export type FormulaValue = string | number | boolean | null;

export interface FormulaColumnDef {
  id: string;
  name: string;
  expression: string;
}

export type FormulaEvalResult =
  | { ok: true; value: FormulaValue }
  | { ok: false; error: string };

type Token =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "eof" };

const TWO_CHAR_OPS = new Set(["==", "!=", "<=", ">=", "&&", "||"]);
const ONE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "<", ">", "!"]);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let str = "";
      let closed = false;
      while (i < input.length) {
        if (input[i] === "\\" && i + 1 < input.length) {
          const next = input[i + 1];
          str += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
          continue;
        }
        if (input[i] === quote) {
          closed = true;
          i++;
          break;
        }
        str += input[i++];
      }
      if (!closed) throw new Error("文字列が閉じられていません");
      tokens.push({ kind: "string", value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(input[i + 1] ?? ""))) {
      let numStr = "";
      let seenDot = false;
      while (i < input.length && (/[0-9]/.test(input[i]) || (!seenDot && input[i] === "."))) {
        if (input[i] === ".") seenDot = true;
        numStr += input[i++];
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) throw new Error(`不正な数値: ${numStr}`);
      tokens.push({ kind: "number", value: parsed });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i])) {
        ident += input[i++];
      }
      tokens.push({ kind: "ident", value: ident });
      continue;
    }
    throw new Error(`解釈できない文字: ${ch}`);
  }
  tokens.push({ kind: "eof" });
  return tokens;
}

function toNumber(v: FormulaValue): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function toBoolean(v: FormulaValue): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v.length > 0;
  return false;
}

function toText(v: FormulaValue): string {
  if (v === null) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function parseIsoDateMs(v: FormulaValue): number | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v.trim());
  return Number.isFinite(ms) ? ms : null;
}

function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function evaluateFormula(
  expression: string,
  properties: readonly Property[],
  record: RecordProjection,
): FormulaEvalResult {
  const trimmed = expression.trim();
  if (!trimmed) return { ok: true, value: "" };

  try {
    const tokens = tokenize(trimmed);
    let pos = 0;
    const peek = () => tokens[pos];
    const next = () => tokens[pos++];

    const resolveProp = (name: string): FormulaValue => {
      const normalized = name.trim();
      if (normalized === "名前" || normalized.toLowerCase() === "title" || normalized.toLowerCase() === "name") {
        return recordTitle(record);
      }
      const prop = properties.find((p) => p.name === normalized || p.id === normalized);
      if (!prop) return null;
      const val = recordValue(record, prop.id);
      if (prop.type === "attachment") return val === undefined ? null : true;
      if (val === undefined) return null;
      return val;
    };

    const callBuiltin = (name: string, args: FormulaValue[]): FormulaValue => {
      switch (name.toLowerCase()) {
        case "prop":
          if (args.length !== 1) throw new Error("prop() は1つの引数が必要です");
          return resolveProp(toText(args[0]));
        case "if":
          if (args.length !== 3) throw new Error("if(条件, 真, 偽) は3つの引数が必要です");
          return toBoolean(args[0]) ? args[1] : args[2];
        case "round": {
          const val = toNumber(args[0] ?? 0);
          const digits = args.length >= 2 ? Math.max(0, Math.min(8, Math.trunc(toNumber(args[1])))) : 0;
          const factor = 10 ** digits;
          return Math.round(val * factor) / factor;
        }
        case "floor":
          return Math.floor(toNumber(args[0] ?? 0));
        case "ceil":
          return Math.ceil(toNumber(args[0] ?? 0));
        case "abs":
          return Math.abs(toNumber(args[0] ?? 0));
        case "min":
          if (args.length === 0) return 0;
          return Math.min(...args.map(toNumber));
        case "max":
          if (args.length === 0) return 0;
          return Math.max(...args.map(toNumber));
        case "sum":
          return args.reduce<number>((acc, a) => acc + toNumber(a), 0);
        case "concat":
          return args.map(toText).join("");
        case "length":
          return toText(args[0] ?? "").length;
        case "upper":
          return toText(args[0] ?? "").toUpperCase();
        case "lower":
          return toText(args[0] ?? "").toLowerCase();
        case "empty": {
          const v = args[0] ?? null;
          return v === null || v === "" || v === false;
        }
        case "contains":
          return toText(args[0] ?? "").includes(toText(args[1] ?? ""));
        case "today":
          return localTodayIso();
        case "daysbetween": {
          const a = parseIsoDateMs(args[0] ?? null);
          const b = parseIsoDateMs(args[1] ?? null);
          if (a === null || b === null) return null;
          return Math.round((a - b) / 86_400_000);
        }
        default:
          throw new Error(`未対応の関数: ${name}`);
      }
    };

    const parseOr = (): FormulaValue => {
      let left = parseAnd();
      while (peek().kind === "op" && (peek() as { kind: "op"; value: string }).value === "||") {
        next();
        const right = parseAnd();
        left = toBoolean(left) || toBoolean(right);
      }
      return left;
    };

    const parseAnd = (): FormulaValue => {
      let left = parseEquality();
      while (peek().kind === "op" && (peek() as { kind: "op"; value: string }).value === "&&") {
        next();
        const right = parseEquality();
        left = toBoolean(left) && toBoolean(right);
      }
      return left;
    };

    const parseEquality = (): FormulaValue => {
      let left = parseComparison();
      while (peek().kind === "op") {
        const op = (peek() as { kind: "op"; value: string }).value;
        if (op !== "==" && op !== "!=") break;
        next();
        const right = parseComparison();
        left = op === "==" ? left === right : left !== right;
      }
      return left;
    };

    const parseComparison = (): FormulaValue => {
      let left = parseAdditive();
      while (peek().kind === "op") {
        const op = (peek() as { kind: "op"; value: string }).value;
        if (op !== "<" && op !== "<=" && op !== ">" && op !== ">=") break;
        next();
        const right = parseAdditive();
        const l = toNumber(left);
        const r = toNumber(right);
        if (op === "<") left = l < r;
        else if (op === "<=") left = l <= r;
        else if (op === ">") left = l > r;
        else left = l >= r;
      }
      return left;
    };

    const parseAdditive = (): FormulaValue => {
      let left = parseMultiplicative();
      while (peek().kind === "op") {
        const op = (peek() as { kind: "op"; value: string }).value;
        if (op !== "+" && op !== "-") break;
        next();
        const right = parseMultiplicative();
        if (op === "+") {
          if (typeof left === "string" || typeof right === "string") {
            left = toText(left) + toText(right);
          } else {
            left = toNumber(left) + toNumber(right);
          }
        } else {
          left = toNumber(left) - toNumber(right);
        }
      }
      return left;
    };

    const parseMultiplicative = (): FormulaValue => {
      let left = parseUnary();
      while (peek().kind === "op") {
        const op = (peek() as { kind: "op"; value: string }).value;
        if (op !== "*" && op !== "/" && op !== "%") break;
        next();
        const right = parseUnary();
        const l = toNumber(left);
        const r = toNumber(right);
        if (op === "*") left = l * r;
        else if (op === "/") left = r === 0 ? null : l / r;
        else left = r === 0 ? null : l % r;
      }
      return left;
    };

    const parseUnary = (): FormulaValue => {
      if (peek().kind === "op") {
        const op = (peek() as { kind: "op"; value: string }).value;
        if (op === "-") {
          next();
          return -toNumber(parseUnary());
        }
        if (op === "!") {
          next();
          return !toBoolean(parseUnary());
        }
      }
      return parsePrimary();
    };

    const parsePrimary = (): FormulaValue => {
      const tok = peek();
      if (tok.kind === "number") {
        next();
        return tok.value;
      }
      if (tok.kind === "string") {
        next();
        return tok.value;
      }
      if (tok.kind === "ident") {
        next();
        if (tok.value === "true") return true;
        if (tok.value === "false") return false;
        if (tok.value === "null") return null;
        if (peek().kind === "lparen") {
          next();
          const args: FormulaValue[] = [];
          if (peek().kind !== "rparen") {
            args.push(parseOr());
            while (peek().kind === "comma") {
              next();
              args.push(parseOr());
            }
          }
          if (peek().kind !== "rparen") throw new Error("閉じ括弧 ')' がありません");
          next();
          return callBuiltin(tok.value, args);
        }
        return resolveProp(tok.value);
      }
      if (tok.kind === "lparen") {
        next();
        const inner = parseOr();
        if (peek().kind !== "rparen") throw new Error("閉じ括弧 ')' がありません");
        next();
        return inner;
      }
      throw new Error("式の構文が正しくありません");
    };

    const value = parseOr();
    if (peek().kind !== "eof") {
      throw new Error("式の末尾に余分なトークンがあります");
    }
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "計算エラー",
    };
  }
}

export function formatFormulaResult(result: FormulaEvalResult): string {
  if (!result.ok) return `#ERR: ${result.error}`;
  if (result.value === null) return "";
  if (typeof result.value === "boolean") return result.value ? "☑" : "☐";
  if (typeof result.value === "number") {
    if (!Number.isFinite(result.value)) return "—";
    return Number.isInteger(result.value)
      ? result.value.toLocaleString("ja-JP")
      : result.value.toLocaleString("ja-JP", { maximumFractionDigits: 2 });
  }
  return result.value;
}

const FORMULA_STORAGE_PREFIX = "folio.db-formulas.v1:";

export function loadFormulaColumns(databaseId: string): FormulaColumnDef[] {
  if (!rendererUiStorage() || !databaseId) return [];
  try {
    const raw = rendererUiStorage()?.getItem(FORMULA_STORAGE_PREFIX + databaseId);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is FormulaColumnDef =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.expression === "string",
    );
  } catch {
    return [];
  }
}

export function saveFormulaColumns(
  databaseId: string,
  columns: readonly FormulaColumnDef[],
): void {
  if (!rendererUiStorage() || !databaseId) return;
  try {
    rendererUiStorage()?.setItem(
      FORMULA_STORAGE_PREFIX + databaseId,
      JSON.stringify(columns),
    );
  } catch {
    // Ignore storage quota errors
  }
}
