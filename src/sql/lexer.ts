import { SqlError, positionAt } from '../errors.js';

export type TokenType =
  | 'keyword'
  | 'identifier'
  | 'string'
  | 'integer'
  | 'real'
  | 'operator'
  | 'eof';

export interface Token {
  type: TokenType;
  /** Keywords are upper-cased; identifiers keep their case with quotes removed. */
  value: string;
  /** Offset of the first character of the token in the source. */
  start: number;
  /** Offset just past the last character of the token. */
  end: number;
  /** True for "quoted", `quoted` and [quoted] identifiers, which are never keywords. */
  quoted: boolean;
}

/**
 * Words the parser treats as keywords. Anything else that looks like a word is
 * an identifier, so tables and columns can use most English words as names.
 */
export const KEYWORDS: ReadonlySet<string> = new Set([
  'ALL', 'AND', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST', 'CHECK', 'CONSTRAINT',
  'CREATE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END', 'ESCAPE',
  'EXISTS', 'FALSE', 'FROM', 'GLOB', 'GROUP', 'HAVING', 'IF', 'IN', 'INSERT', 'INTO',
  'IS', 'ISNULL', 'JOIN', 'KEY', 'LIKE', 'LIMIT', 'NOT', 'NOTNULL', 'NULL', 'OFFSET',
  'ON', 'OR', 'ORDER', 'PRIMARY', 'SELECT', 'SET', 'TABLE', 'THEN', 'TRUE', 'UNION',
  'UNIQUE', 'UPDATE', 'VALUES', 'WHEN', 'WHERE',
]);

const OPERATORS = [
  '||', '<=', '>=', '==', '!=', '<>', '<<', '>>',
  '+', '-', '*', '/', '%', '<', '>', '=', '(', ')', ',', ';', '.', '&', '|', '~', '?',
];

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
}

/** Splits SQL text into tokens. Comments and whitespace are dropped. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const fail = (message: string, at: number): never => {
    throw new SqlError(message, positionAt(source, at));
  };

  while (i < source.length) {
    const ch = source[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // -- line comment
    if (ch === '-' && source[i + 1] === '-') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }

    // /* block comment */
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) fail('unterminated comment', i);
      i = close + 2;
      continue;
    }

    const start = i;

    // 'string literal' with '' as an escaped quote
    if (ch === "'") {
      let value = '';
      i++;
      for (;;) {
        if (i >= source.length) fail('unterminated string literal', start);
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += source[i];
        i++;
      }
      tokens.push({ type: 'string', value, start, end: i, quoted: false });
      continue;
    }

    // "identifier", `identifier` or [identifier]
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let value = '';
      i++;
      for (;;) {
        if (i >= source.length) fail('unterminated quoted identifier', start);
        if (source[i] === close) {
          if (close !== ']' && source[i + 1] === close) {
            value += close;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += source[i];
        i++;
      }
      if (value.length === 0) fail('empty quoted identifier', start);
      tokens.push({ type: 'identifier', value, start, end: i, quoted: true });
      continue;
    }

    // Numbers: 42, 3.14, .5, 1e10, 0x1F
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        const digitsStart = i;
        while (i < source.length && /[0-9A-Fa-f]/.test(source[i]!)) i++;
        if (i === digitsStart) fail('malformed hex literal', start);
        if (i < source.length && isIdentPart(source[i]!)) fail('malformed hex literal', start);
        tokens.push({ type: 'integer', value: source.slice(start, i), start, end: i, quoted: false });
        continue;
      }
      let isReal = false;
      while (i < source.length && /[0-9]/.test(source[i]!)) i++;
      if (source[i] === '.') {
        isReal = true;
        i++;
        while (i < source.length && /[0-9]/.test(source[i]!)) i++;
      }
      if (source[i] === 'e' || source[i] === 'E') {
        const save = i;
        i++;
        if (source[i] === '+' || source[i] === '-') i++;
        if (/[0-9]/.test(source[i] ?? '')) {
          isReal = true;
          while (i < source.length && /[0-9]/.test(source[i]!)) i++;
        } else {
          i = save;
        }
      }
      if (i < source.length && isIdentStart(source[i]!)) {
        fail(`unrecognized token: "${source.slice(start, i + 1)}"`, start);
      }
      tokens.push({
        type: isReal ? 'real' : 'integer',
        value: source.slice(start, i),
        start,
        end: i,
        quoted: false,
      });
      continue;
    }

    if (isIdentStart(ch)) {
      while (i < source.length && isIdentPart(source[i]!)) i++;
      const word = source.slice(start, i);
      const upper = word.toUpperCase();
      if (KEYWORDS.has(upper)) {
        tokens.push({ type: 'keyword', value: upper, start, end: i, quoted: false });
      } else {
        tokens.push({ type: 'identifier', value: word, start, end: i, quoted: false });
      }
      continue;
    }

    const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
    if (op !== undefined) {
      i += op.length;
      tokens.push({ type: 'operator', value: op, start, end: i, quoted: false });
      continue;
    }

    fail(`unrecognized token: "${ch}"`, i);
  }

  tokens.push({ type: 'eof', value: '', start: source.length, end: source.length, quoted: false });
  return tokens;
}
