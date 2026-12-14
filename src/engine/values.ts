/**
 * Value semantics. QuarryDB follows SQLite's model: every value has one of
 * four storage classes, and a column's declared type only gives it an
 * "affinity" that nudges values toward a class.
 *
 *   NULL    -> null
 *   INTEGER -> bigint  (64-bit, like SQLite)
 *   REAL    -> number  (IEEE double)
 *   TEXT    -> string
 *
 * BLOBs are not supported yet.
 */
export type SqlValue = null | bigint | number | string;

export type Affinity = 'INTEGER' | 'REAL' | 'NUMERIC' | 'TEXT' | 'BLOB';

export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;

export function typeOf(value: SqlValue): 'null' | 'integer' | 'real' | 'text' {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return 'integer';
  if (typeof value === 'number') return 'real';
  return 'text';
}

/** SQLite's rules for turning a declared column type into an affinity. */
export function affinityOf(declaredType: string): Affinity {
  const t = declaredType.toUpperCase();
  if (t.includes('INT')) return 'INTEGER';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT';
  if (t.includes('BLOB') || t.trim() === '') return 'BLOB';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function inInt64(n: bigint): boolean {
  return n >= INT64_MIN && n <= INT64_MAX;
}

/** A real that holds a whole number small enough to be stored as an INTEGER. */
function realToIntegerIfExact(n: number): bigint | null {
  if (!Number.isInteger(n)) return null;
  if (n < -9223372036854775808 || n >= 9223372036854775808) return null;
  return BigInt(n);
}

const INTEGER_TEXT = /^\s*[+-]?\d+\s*$/;
const REAL_TEXT = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/;

/**
 * Parses text that is entirely a number (surrounding spaces allowed).
 * Returns null when the text is not a well-formed number.
 */
export function parseNumericText(text: string): bigint | number | null {
  if (INTEGER_TEXT.test(text)) {
    const n = BigInt(text.trim());
    return inInt64(n) ? n : Number(n);
  }
  if (REAL_TEXT.test(text)) return Number(text.trim());
  return null;
}

const NUMERIC_PREFIX = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/;

/**
 * Converts any value to a number the way arithmetic does: text uses its
 * longest numeric prefix, and text with no numeric prefix becomes 0.
 */
export function toNumeric(value: SqlValue): bigint | number | null {
  if (value === null) return null;
  if (typeof value !== 'string') return value;
  const match = NUMERIC_PREFIX.exec(value);
  if (!match) return 0n;
  const literal = match[0].trim();
  if (/^[+-]?\d+$/.test(literal)) {
    const n = BigInt(literal);
    return inInt64(n) ? n : Number(n);
  }
  return Number(literal);
}

/**
 * Converts any value to an INTEGER the way SQLite's integer conversion does:
 * text keeps only its leading integer digits ("1e2" -> 1, "12.9" -> 12).
 */
export function toInteger(value: SqlValue): bigint | null {
  if (value === null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return clampToInteger(value);
  const match = /^\s*[+-]?\d+/.exec(value);
  if (!match) return 0n;
  const n = BigInt(match[0].trim());
  if (n > INT64_MAX) return INT64_MAX;
  if (n < INT64_MIN) return INT64_MIN;
  return n;
}

/** Formats a REAL the way SQLite does: 15 significant digits if that round-trips, else 17. */
export function formatReal(n: number): string {
  if (Number.isNaN(n)) return '';
  if (n === Infinity) return 'Inf';
  if (n === -Infinity) return '-Inf';
  if (n === 0) return '0.0';
  let precision = 15;
  if (Number(n.toPrecision(15)) !== n) precision = 17;
  const [mantissa, expText] = n.toExponential(precision - 1).split('e') as [string, string];
  const negative = mantissa.startsWith('-');
  const digits = mantissa.replace('-', '').replace('.', '').replace(/0+$/, '') || '0';
  const exp = Number(expText);
  const sign = negative ? '-' : '';

  if (exp < -4 || exp >= 17) {
    const rest = digits.slice(1) || '0';
    const expDigits = String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${digits[0]}.${rest}e${exp < 0 ? '-' : '+'}${expDigits}`;
  }
  if (exp < 0) {
    return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  }
  const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
  const fracPart = digits.slice(exp + 1) || '0';
  return `${sign}${intPart}.${fracPart}`;
}

export function toText(value: SqlValue): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  return formatReal(value);
}

/** Applies a column's affinity to a value about to be stored or compared. */
export function applyAffinity(value: SqlValue, affinity: Affinity): SqlValue {
  if (value === null) return null;
  switch (affinity) {
    case 'TEXT':
      return typeof value === 'string' ? value : toText(value);
    case 'INTEGER':
    case 'NUMERIC': {
      if (typeof value === 'string') {
        const parsed = parseNumericText(value);
        if (parsed === null) return value;
        if (typeof parsed === 'number') return realToIntegerIfExact(parsed) ?? parsed;
        return parsed;
      }
      if (typeof value === 'number') return realToIntegerIfExact(value) ?? value;
      return value;
    }
    case 'REAL': {
      if (typeof value === 'string') {
        const parsed = parseNumericText(value);
        return parsed === null ? value : Number(parsed);
      }
      return typeof value === 'bigint' ? Number(value) : value;
    }
    case 'BLOB':
      return value;
  }
}

/** CAST(value AS type). */
export function castTo(value: SqlValue, typeName: string): SqlValue {
  if (value === null) return null;
  const affinity = affinityOf(typeName);
  switch (affinity) {
    case 'TEXT':
    case 'BLOB':
      return toText(value);
    case 'REAL': {
      const n = toNumeric(value);
      return n === null ? null : Number(n);
    }
    case 'INTEGER':
      return toInteger(value);
    case 'NUMERIC': {
      if (typeof value === 'string') {
        const n = toNumeric(value);
        if (typeof n === 'number') return realToIntegerIfExact(n) ?? n;
        return n;
      }
      // Casting a number to NUMERIC is a no-op, even for a whole-valued REAL.
      return value;
    }
  }
}

/** Truncates a real toward zero, saturating at the 64-bit integer limits. */
export function clampToInteger(n: number): bigint {
  if (Number.isNaN(n)) return 0n;
  if (n >= 9223372036854775807) return INT64_MAX;
  if (n <= -9223372036854775808) return INT64_MIN;
  return BigInt(Math.trunc(n));
}

/** Compares two numbers of either class exactly. */
function compareNumbers(a: bigint | number, b: bigint | number): number {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  // Mixed: compare the integer with the real without losing precision.
  const [big, real, flip] =
    typeof a === 'bigint' ? [a, b as number, 1] : [b as bigint, a as number, -1];
  if (real === Infinity) return -1 * flip;
  if (real === -Infinity) return 1 * flip;
  const floor = Math.floor(real);
  const floorBig = BigInt(floor);
  if (big < floorBig) return -1 * flip;
  if (big > floorBig) return 1 * flip;
  return floor === real ? 0 : -1 * flip;
}

/** Binary (code point) comparison, which matches comparing UTF-8 bytes. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(i)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    if (ca > 0xffff) i++;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function classRank(value: SqlValue): number {
  if (value === null) return 0;
  if (typeof value === 'string') return 2;
  return 1;
}

/**
 * Total order used by ORDER BY, DISTINCT and comparisons:
 * NULL < numbers (by value) < text (binary order).
 */
export function compareValues(a: SqlValue, b: SqlValue): number {
  const ra = classRank(a);
  const rb = classRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return 0;
  if (ra === 1) return compareNumbers(a as bigint | number, b as bigint | number);
  return compareText(a as string, b as string);
}

/** Truthiness of a WHERE / CASE / AND / OR operand: true, false or null (unknown). */
export function truthy(value: SqlValue): boolean | null {
  if (value === null) return null;
  const n = toNumeric(value);
  if (n === null) return null;
  return typeof n === 'bigint' ? n !== 0n : n !== 0;
}

export function fromBoolean(b: boolean | null): SqlValue {
  return b === null ? null : b ? 1n : 0n;
}

/** A string key such that two values get the same key exactly when they compare equal. */
export function valueKey(value: SqlValue): string {
  if (value === null) return 'n';
  if (typeof value === 'string') return `t${value}`;
  if (typeof value === 'bigint') return `i${value}`;
  const exact = realToIntegerIfExact(value);
  return exact !== null ? `i${exact}` : `r${value}`;
}

export function rowKey(values: readonly SqlValue[]): string {
  return JSON.stringify(values.map(valueKey));
}

/** Integer arithmetic falls back to REAL on 64-bit overflow, as in SQLite. */
export function arithmetic(op: '+' | '-' | '*' | '/' | '%', left: SqlValue, right: SqlValue): SqlValue {
  const a = toNumeric(left);
  const b = toNumeric(right);
  if (a === null || b === null) return null;

  if (typeof a === 'bigint' && typeof b === 'bigint') {
    let result: bigint;
    switch (op) {
      case '+':
        result = a + b;
        break;
      case '-':
        result = a - b;
        break;
      case '*':
        result = a * b;
        break;
      case '/':
        if (b === 0n) return null;
        result = a / b;
        break;
      case '%':
        if (b === 0n) return null;
        result = a % b;
        break;
    }
    return inInt64(result) ? result : realArithmetic(op, Number(a), Number(b));
  }
  if (op === '%') {
    // SQLite converts the original operands to integers (text keeps only its
    // leading digits, so '1e2' becomes 1) and returns the remainder as a REAL.
    const ia = toInteger(left)!;
    const ib = toInteger(right)!;
    if (ib === 0n) return null;
    return Number(ia % ib);
  }
  return realArithmetic(op, Number(a), Number(b));
}

function realArithmetic(op: '+' | '-' | '*' | '/' | '%', a: number, b: number): SqlValue {
  let result: number;
  switch (op) {
    case '+':
      result = a + b;
      break;
    case '-':
      result = a - b;
      break;
    case '*':
      result = a * b;
      break;
    case '/':
      if (b === 0) return null;
      result = a / b;
      break;
    case '%':
      if (Math.trunc(b) === 0) return null;
      result = Math.trunc(a) % Math.trunc(b);
      break;
  }
  return Number.isNaN(result) ? null : result;
}
