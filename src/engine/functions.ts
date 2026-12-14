import { SqlError } from '../errors.js';
import {
  INT64_MIN,
  compareValues,
  toInteger,
  toNumeric,
  toText,
  typeOf,
  type SqlValue,
} from './values.js';

export interface ScalarFunction {
  minArgs: number;
  maxArgs: number;
  call(args: SqlValue[]): SqlValue;
}

/** Aggregate functions are parsed but rejected until GROUP BY lands. */
export const AGGREGATE_NAMES: ReadonlySet<string> = new Set([
  'COUNT', 'SUM', 'AVG', 'TOTAL', 'GROUP_CONCAT', 'STRING_AGG',
]);

function toInt(value: SqlValue): bigint {
  return toInteger(value) ?? 0n;
}

/** Characters as code points, so substr/length agree with SQLite on non-ASCII text. */
function chars(text: string): string[] {
  return Array.from(text);
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function asciiUpper(text: string): string {
  return text.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function trimWith(text: string, set: string, left: boolean, right: boolean): string {
  const remove = new Set(chars(set));
  const list = chars(text);
  let from = 0;
  let to = list.length;
  if (left) while (from < to && remove.has(list[from]!)) from++;
  if (right) while (to > from && remove.has(list[to - 1]!)) to--;
  return list.slice(from, to).join('');
}

function makeTrim(left: boolean, right: boolean): ScalarFunction {
  return {
    minArgs: 1,
    maxArgs: 2,
    call([value, set]) {
      const text = toText(value!);
      if (text === null) return null;
      const characters = set === undefined ? ' ' : toText(set);
      if (characters === null) return null;
      return trimWith(text, characters, left, right);
    },
  };
}

/** SQLite's substr(), including its handling of zero and negative positions. */
function substr(text: string, startArg: SqlValue, lengthArg: SqlValue | undefined): string {
  const list = chars(text);
  const len = BigInt(list.length);
  let p1 = toInt(startArg);
  let p2: bigint;
  let negativeLength = false;
  if (lengthArg !== undefined) {
    p2 = toInt(lengthArg);
    if (p2 < 0n) {
      p2 = -p2;
      negativeLength = true;
    }
  } else {
    p2 = 1_000_000_000n; // SQLite uses its maximum string length here
  }
  if (p1 < 0n) {
    p1 += len;
    if (p1 < 0n) {
      p2 += p1;
      if (p2 < 0n) p2 = 0n;
      p1 = 0n;
    }
  } else if (p1 > 0n) {
    p1 -= 1n;
  } else if (p2 > 0n) {
    p2 -= 1n;
  }
  if (negativeLength) {
    p1 -= p2;
    if (p1 < 0n) {
      p2 += p1;
      p1 = 0n;
    }
  }
  if (p1 + p2 > len) {
    p2 = len - p1;
    if (p2 < 0n) p2 = 0n;
  }
  return list.slice(Number(p1), Number(p1 + p2)).join('');
}

/** round() always returns a REAL and rounds halves away from zero. */
function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  if (digits === 0) {
    return value < 0 ? -Math.round(-value) : Math.round(value);
  }
  if (Math.abs(value) >= 4503599627370496) return value; // already has no fractional bits
  const fixed = Math.abs(value).toFixed(digits);
  const rounded = Number(fixed);
  return value < 0 ? -rounded : rounded;
}

export const FUNCTIONS: ReadonlyMap<string, ScalarFunction> = new Map<string, ScalarFunction>([
  ['ABS', {
    minArgs: 1,
    maxArgs: 1,
    call([value]) {
      if (value === null || value === undefined) return null;
      const n = typeof value === 'string' ? Number(toNumeric(value)) : value;
      if (typeof n === 'bigint') {
        if (n === INT64_MIN) throw new SqlError('integer overflow');
        return n < 0n ? -n : n;
      }
      return Math.abs(n);
    },
  }],
  ['LENGTH', {
    minArgs: 1,
    maxArgs: 1,
    call([value]) {
      const text = toText(value!);
      return text === null ? null : BigInt(chars(text).length);
    },
  }],
  ['LOWER', {
    minArgs: 1,
    maxArgs: 1,
    call([value]) {
      const text = toText(value!);
      return text === null ? null : asciiLower(text);
    },
  }],
  ['UPPER', {
    minArgs: 1,
    maxArgs: 1,
    call([value]) {
      const text = toText(value!);
      return text === null ? null : asciiUpper(text);
    },
  }],
  ['SUBSTR', {
    minArgs: 2,
    maxArgs: 3,
    call([value, start, length]) {
      if (value === null || start === null || length === null) return null;
      return substr(toText(value!)!, start!, length);
    },
  }],
  ['TRIM', makeTrim(true, true)],
  ['LTRIM', makeTrim(true, false)],
  ['RTRIM', makeTrim(false, true)],
  ['REPLACE', {
    minArgs: 3,
    maxArgs: 3,
    call([value, search, replacement]) {
      const text = toText(value!);
      const find = toText(search!);
      if (text === null || find === null) return null;
      if (find === '') return text; // checked before the replacement, as in SQLite
      const with_ = toText(replacement!);
      if (with_ === null) return null;
      return text.split(find).join(with_);
    },
  }],
  ['INSTR', {
    minArgs: 2,
    maxArgs: 2,
    call([haystack, needle]) {
      const text = toText(haystack!);
      const find = toText(needle!);
      if (text === null || find === null) return null;
      const index = text.indexOf(find);
      if (index === -1) return 0n;
      return BigInt(chars(text.slice(0, index)).length + 1);
    },
  }],
  ['ROUND', {
    minArgs: 1,
    maxArgs: 2,
    call([value, digitsArg]) {
      if (value === null || digitsArg === null) return null;
      const n = toNumeric(value!);
      if (n === null) return null;
      let digits = digitsArg === undefined ? 0n : toInt(digitsArg);
      if (digits < 0n) digits = 0n;
      if (digits > 30n) digits = 30n;
      return round(Number(n), Number(digits));
    },
  }],
  ['COALESCE', {
    minArgs: 2,
    maxArgs: Infinity,
    call(args) {
      return args.find((a) => a !== null) ?? null;
    },
  }],
  ['IFNULL', {
    minArgs: 2,
    maxArgs: 2,
    call([a, b]) {
      return a ?? b ?? null;
    },
  }],
  ['NULLIF', {
    minArgs: 2,
    maxArgs: 2,
    call([a, b]) {
      if (a === null || a === undefined) return null;
      if (b !== null && b !== undefined && compareValues(a, b) === 0) return null;
      return a;
    },
  }],
  ['IIF', {
    minArgs: 3,
    maxArgs: 3,
    // Evaluated lazily by the expression compiler; this is only a fallback.
    call() {
      throw new SqlError('iif() must be compiled lazily');
    },
  }],
  ['TYPEOF', {
    minArgs: 1,
    maxArgs: 1,
    call([value]) {
      return typeOf(value ?? null);
    },
  }],
  ['MIN', {
    minArgs: 2,
    maxArgs: Infinity,
    call(args) {
      if (args.some((a) => a === null)) return null;
      // Like SQLite, a later argument wins a tie.
      return args.reduce((best, a) => (compareValues(best, a) >= 0 ? a : best));
    },
  }],
  ['MAX', {
    minArgs: 2,
    maxArgs: Infinity,
    call(args) {
      if (args.some((a) => a === null)) return null;
      return args.reduce((best, a) => (compareValues(a, best) > 0 ? a : best));
    },
  }],
]);
