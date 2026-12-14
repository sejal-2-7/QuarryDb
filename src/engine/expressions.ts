import { SqlError } from '../errors.js';
import type { Expr } from '../sql/ast.js';
import { AGGREGATE_NAMES, FUNCTIONS } from './functions.js';
import {
  INT64_MIN,
  affinityOf,
  applyAffinity,
  arithmetic,
  castTo,
  compareValues,
  fromBoolean,
  toNumeric,
  toText,
  truthy,
  type Affinity,
  type SqlValue,
} from './values.js';

/** One row as seen by an expression: its rowid and its column values. */
export interface RowView {
  rowid: bigint;
  values: readonly SqlValue[];
}

export interface ScopeColumn {
  name: string;
  affinity: Affinity;
}

/** The table an expression may refer to. `null` scope means no FROM clause. */
export interface Scope {
  /** Name the table is referenced by: its alias if it has one, else its name. */
  reference: string;
  columns: readonly ScopeColumn[];
  /** Index of the INTEGER PRIMARY KEY column, which is the rowid, or -1. */
  rowidColumn: number;
}

export interface Compiled {
  evaluate(row: RowView | null): SqlValue;
  /** Affinity used for comparisons; null means "no affinity". */
  affinity: Affinity | null;
}

const ROWID_NAMES = new Set(['rowid', 'oid', '_rowid_']);

function isNumericAffinity(a: Affinity | null): boolean {
  return a === 'INTEGER' || a === 'REAL' || a === 'NUMERIC';
}

/** SQLite applies an affinity to one side of a comparison depending on both sides. */
export function prepareComparison(
  left: SqlValue,
  right: SqlValue,
  leftAffinity: Affinity | null,
  rightAffinity: Affinity | null,
): [SqlValue, SqlValue] {
  if (isNumericAffinity(leftAffinity) && !isNumericAffinity(rightAffinity)) {
    return [left, applyAffinity(right, 'NUMERIC')];
  }
  if (isNumericAffinity(rightAffinity) && !isNumericAffinity(leftAffinity)) {
    return [applyAffinity(left, 'NUMERIC'), right];
  }
  if (leftAffinity === 'TEXT' && rightAffinity === null) return [left, applyAffinity(right, 'TEXT')];
  if (rightAffinity === 'TEXT' && leftAffinity === null) return [applyAffinity(left, 'TEXT'), right];
  return [left, right];
}

/**
 * For `x IN (list)` SQLite uses the affinity of x alone and applies it to both
 * sides of every comparison (no affinity means no conversion).
 */
function inListEquals(value: SqlValue, candidate: SqlValue, affinity: Affinity | null): boolean {
  let a = value;
  let b = candidate;
  if (isNumericAffinity(affinity)) {
    a = applyAffinity(a, 'NUMERIC');
    b = applyAffinity(b, 'NUMERIC');
  } else if (affinity === 'TEXT') {
    a = applyAffinity(a, 'TEXT');
    b = applyAffinity(b, 'TEXT');
  }
  return compareValues(a, b) === 0;
}

function compareOp(op: '<' | '<=' | '>' | '>=' | '=' | '!=', c: number): boolean {
  switch (op) {
    case '<':
      return c < 0;
    case '<=':
      return c <= 0;
    case '>':
      return c > 0;
    case '>=':
      return c >= 0;
    case '=':
      return c === 0;
    case '!=':
      return c !== 0;
  }
}

/** Compares two compiled operands; returns null when either side is NULL. */
function compareCompiled(
  op: '<' | '<=' | '>' | '>=' | '=' | '!=',
  a: SqlValue,
  b: SqlValue,
  aAffinity: Affinity | null,
  bAffinity: Affinity | null,
): boolean | null {
  if (a === null || b === null) return null;
  const [x, y] = prepareComparison(a, b, aAffinity, bAffinity);
  return compareOp(op, compareValues(x, y));
}

function and(a: boolean | null, b: () => boolean | null): boolean | null {
  if (a === false) return false;
  const right = b();
  if (right === false) return false;
  if (a === null || right === null) return null;
  return true;
}

function or(a: boolean | null, b: () => boolean | null): boolean | null {
  if (a === true) return true;
  const right = b();
  if (right === true) return true;
  if (a === null || right === null) return null;
  return false;
}

/** LIKE matching: % and _ wildcards, ASCII letters compare case-insensitively. */
export function likeMatch(text: string, pattern: string, escape: string | null): boolean {
  const s = Array.from(text);
  const p = Array.from(pattern);
  const fold = (c: string): string => (c >= 'A' && c <= 'Z' ? c.toLowerCase() : c);
  // Tokenize the pattern so escaped wildcards become literals.
  const tokens: { kind: 'any' | 'one' | 'char'; ch: string }[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (escape !== null && c === escape) {
      i++;
      if (i >= p.length) return false;
      tokens.push({ kind: 'char', ch: fold(p[i]!) });
    } else if (c === '%') {
      tokens.push({ kind: 'any', ch: '' });
    } else if (c === '_') {
      tokens.push({ kind: 'one', ch: '' });
    } else {
      tokens.push({ kind: 'char', ch: fold(c) });
    }
  }
  // Classic wildcard matching with backtracking to the last %.
  let si = 0;
  let ti = 0;
  let starToken = -1;
  let starText = 0;
  while (si < s.length) {
    const token = tokens[ti];
    if (token && (token.kind === 'one' || (token.kind === 'char' && token.ch === fold(s[si]!)))) {
      si++;
      ti++;
    } else if (token && token.kind === 'any') {
      starToken = ti;
      starText = si;
      ti++;
    } else if (starToken !== -1) {
      ti = starToken + 1;
      starText++;
      si = starText;
    } else {
      return false;
    }
  }
  while (ti < tokens.length && tokens[ti]!.kind === 'any') ti++;
  return ti === tokens.length;
}

function negate(value: SqlValue): SqlValue {
  const n = toNumeric(value);
  if (n === null) return null;
  if (typeof n === 'bigint') return n === INT64_MIN ? -Number(n) : -n;
  return -n;
}

/**
 * Compiles an expression tree into a closure. Column names are resolved here,
 * once, so a bad column name fails even when the table is empty.
 */
export function compileExpression(expr: Expr, scope: Scope | null): Compiled {
  const sub = (e: Expr): Compiled => compileExpression(e, scope);

  switch (expr.kind) {
    case 'literal': {
      const value = expr.value;
      return { evaluate: () => value, affinity: null };
    }

    case 'column':
      return compileColumn(expr.table, expr.name, scope);

    case 'unary': {
      const operand = sub(expr.operand);
      switch (expr.op) {
        case '+':
          return { evaluate: (row) => operand.evaluate(row), affinity: null };
        case '-':
          return { evaluate: (row) => negate(operand.evaluate(row)), affinity: null };
        case 'NOT':
          return {
            evaluate: (row) => {
              const t = truthy(operand.evaluate(row));
              return t === null ? null : fromBoolean(!t);
            },
            affinity: null,
          };
      }
      break;
    }

    case 'binary': {
      const left = sub(expr.left);
      const right = sub(expr.right);
      const op = expr.op;
      switch (op) {
        case 'AND':
          return {
            evaluate: (row) => fromBoolean(and(truthy(left.evaluate(row)), () => truthy(right.evaluate(row)))),
            affinity: null,
          };
        case 'OR':
          return {
            evaluate: (row) => fromBoolean(or(truthy(left.evaluate(row)), () => truthy(right.evaluate(row)))),
            affinity: null,
          };
        case '||':
          return {
            evaluate: (row) => {
              const a = toText(left.evaluate(row));
              const b = toText(right.evaluate(row));
              return a === null || b === null ? null : a + b;
            },
            affinity: null,
          };
        case '+':
        case '-':
        case '*':
        case '/':
        case '%':
          return {
            evaluate: (row) => arithmetic(op, left.evaluate(row), right.evaluate(row)),
            affinity: null,
          };
        case 'IS':
        case 'IS NOT':
          return {
            evaluate: (row) => {
              const a = left.evaluate(row);
              const b = right.evaluate(row);
              let same: boolean;
              if (a === null || b === null) same = a === b;
              else same = compareCompiled('=', a, b, left.affinity, right.affinity) === true;
              return fromBoolean(op === 'IS' ? same : !same);
            },
            affinity: null,
          };
        default:
          return {
            evaluate: (row) =>
              fromBoolean(compareCompiled(op, left.evaluate(row), right.evaluate(row), left.affinity, right.affinity)),
            affinity: null,
          };
      }
    }

    case 'between': {
      const operand = sub(expr.operand);
      const low = sub(expr.low);
      const high = sub(expr.high);
      const negated = expr.negated;
      return {
        evaluate: (row) => {
          const v = operand.evaluate(row);
          const result = and(
            compareCompiled('>=', v, low.evaluate(row), operand.affinity, low.affinity),
            () => compareCompiled('<=', v, high.evaluate(row), operand.affinity, high.affinity),
          );
          return fromBoolean(result === null ? null : negated ? !result : result);
        },
        affinity: null,
      };
    }

    case 'in': {
      const operand = sub(expr.operand);
      const list = expr.list.map(sub);
      const negated = expr.negated;
      return {
        evaluate: (row) => {
          if (list.length === 0) return fromBoolean(negated);
          const v = operand.evaluate(row);
          if (v === null) return null;
          let sawNull = false;
          for (const item of list) {
            const candidate = item.evaluate(row);
            if (candidate === null) {
              sawNull = true;
              continue;
            }
            if (inListEquals(v, candidate, operand.affinity)) return fromBoolean(!negated);
          }
          return sawNull ? null : fromBoolean(negated);
        },
        affinity: null,
      };
    }

    case 'like': {
      const operand = sub(expr.operand);
      const pattern = sub(expr.pattern);
      const escape = expr.escape ? sub(expr.escape) : null;
      const negated = expr.negated;
      return {
        evaluate: (row) => {
          const text = toText(operand.evaluate(row));
          const pat = toText(pattern.evaluate(row));
          let esc: string | null = null;
          if (escape) {
            esc = toText(escape.evaluate(row));
            if (esc === null) return null;
            if (Array.from(esc).length !== 1) {
              throw new SqlError('ESCAPE expression must be a single character');
            }
          }
          if (text === null || pat === null) return null;
          const matched = likeMatch(text, pat, esc);
          return fromBoolean(negated ? !matched : matched);
        },
        affinity: null,
      };
    }

    case 'case': {
      const base = expr.base ? sub(expr.base) : null;
      const whens = expr.whens.map((w) => ({ when: sub(w.when), then: sub(w.then) }));
      const otherwise = expr.otherwise ? sub(expr.otherwise) : null;
      return {
        evaluate: (row) => {
          const baseValue = base ? base.evaluate(row) : null;
          for (const w of whens) {
            const matched = base
              ? compareCompiled('=', baseValue, w.when.evaluate(row), base.affinity, w.when.affinity) === true
              : truthy(w.when.evaluate(row)) === true;
            if (matched) return w.then.evaluate(row);
          }
          return otherwise ? otherwise.evaluate(row) : null;
        },
        affinity: null,
      };
    }

    case 'cast': {
      const operand = sub(expr.operand);
      const typeName = expr.typeName;
      return { evaluate: (row) => castTo(operand.evaluate(row), typeName), affinity: affinityOf(typeName) };
    }

    case 'call':
      return compileCall(expr, scope);
  }
  throw new SqlError('unsupported expression');
}

function compileColumn(table: string | null, name: string, scope: Scope | null): Compiled {
  const display = table ? `${table}.${name}` : name;
  if (scope === null) throw new SqlError(`no such column: ${display}`);
  if (table !== null && table.toLowerCase() !== scope.reference.toLowerCase()) {
    throw new SqlError(`no such column: ${display}`);
  }
  const lower = name.toLowerCase();
  const index = scope.columns.findIndex((c) => c.name.toLowerCase() === lower);
  if (index !== -1) {
    const affinity = scope.columns[index]!.affinity;
    if (index === scope.rowidColumn) {
      return { evaluate: (row) => (row ? row.rowid : null), affinity };
    }
    return { evaluate: (row) => (row ? row.values[index]! : null), affinity };
  }
  if (ROWID_NAMES.has(lower)) {
    return { evaluate: (row) => (row ? row.rowid : null), affinity: 'INTEGER' };
  }
  throw new SqlError(`no such column: ${display}`);
}

function compileCall(expr: Extract<Expr, { kind: 'call' }>, scope: Scope | null): Compiled {
  const name = expr.name;
  const isAggregate = AGGREGATE_NAMES.has(name) || ((name === 'MIN' || name === 'MAX') && expr.args.length === 1);
  if (isAggregate) {
    throw new SqlError(`aggregate functions like ${name.toLowerCase()}() are not supported yet`);
  }
  if (expr.star || expr.distinct) {
    throw new SqlError(`wrong number of arguments to function ${name.toLowerCase()}()`);
  }
  const fn = FUNCTIONS.get(name);
  if (!fn) throw new SqlError(`no such function: ${name.toLowerCase()}`);
  if (expr.args.length < fn.minArgs || expr.args.length > fn.maxArgs) {
    throw new SqlError(`wrong number of arguments to function ${name.toLowerCase()}()`);
  }
  const args = expr.args.map((a) => compileExpression(a, scope));

  // Functions that must not evaluate every argument.
  if (name === 'IIF') {
    const [cond, yes, no] = args as [Compiled, Compiled, Compiled];
    return {
      evaluate: (row) => (truthy(cond.evaluate(row)) === true ? yes.evaluate(row) : no.evaluate(row)),
      affinity: null,
    };
  }
  if (name === 'COALESCE' || name === 'IFNULL') {
    return {
      evaluate: (row) => {
        for (const a of args) {
          const v = a.evaluate(row);
          if (v !== null) return v;
        }
        return null;
      },
      affinity: null,
    };
  }

  return { evaluate: (row) => fn.call(args.map((a) => a.evaluate(row))), affinity: null };
}

/** Evaluates an expression that may not refer to any column (LIMIT, DEFAULT, ...). */
export function evaluateConstant(expr: Expr, what: string): SqlValue {
  let compiled: Compiled;
  try {
    compiled = compileExpression(expr, null);
  } catch (error) {
    if (error instanceof SqlError && error.message.startsWith('no such column')) {
      throw new SqlError(`${what} must be a constant expression`);
    }
    throw error;
  }
  return compiled.evaluate(null);
}
