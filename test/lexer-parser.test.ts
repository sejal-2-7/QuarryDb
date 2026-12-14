import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SqlError } from '../src/errors.js';
import { tokenize } from '../src/sql/lexer.js';
import { parse, parseExpression } from '../src/sql/parser.js';

describe('lexer', () => {
  test('splits keywords, identifiers, literals and operators', () => {
    const tokens = tokenize("select \"My Col\", x2 from [t] where a <= 1.5e3 || 'it''s'; -- done");
    assert.deepEqual(
      tokens.map((t) => [t.type, t.value]),
      [
        ['keyword', 'SELECT'],
        ['identifier', 'My Col'],
        ['operator', ','],
        ['identifier', 'x2'],
        ['keyword', 'FROM'],
        ['identifier', 't'],
        ['keyword', 'WHERE'],
        ['identifier', 'a'],
        ['operator', '<='],
        ['real', '1.5e3'],
        ['operator', '||'],
        ['string', "it's"],
        ['operator', ';'],
        ['eof', ''],
      ],
    );
  });

  test('skips block comments and keeps source offsets', () => {
    const tokens = tokenize('/* hi */ 42');
    assert.equal(tokens[0]!.value, '42');
    assert.equal(tokens[0]!.start, 9);
  });

  test('reports the line and column of bad input', () => {
    assert.throws(
      () => tokenize("SELECT 1,\n  'unterminated"),
      (error: unknown) => error instanceof SqlError && error.position?.line === 2 && error.position.column === 3,
    );
    assert.throws(() => tokenize('SELECT 12abc'), /unrecognized token/);
    assert.throws(() => tokenize('SELECT @'), /unrecognized token/);
  });

  test('hex literals', () => {
    assert.deepEqual(parseExpression('0x1F'), { kind: 'literal', value: 31n, start: 7, end: 11 });
    assert.equal((parseExpression('0xFFFFFFFFFFFFFFFF') as { value: bigint }).value, -1n);
    assert.throws(() => parseExpression('0x1FFFFFFFFFFFFFFFF'), /too big/);
  });
});

describe('parser', () => {
  test('respects SQLite operator precedence', () => {
    const expr = parseExpression('1 + 2 * 3 = 7 AND NOT x OR y');
    assert.equal(expr.kind, 'binary');
    if (expr.kind !== 'binary') return;
    assert.equal(expr.op, 'OR');
    const and = expr.left;
    assert.ok(and.kind === 'binary' && and.op === 'AND');
    const eq = and.kind === 'binary' ? and.left : null;
    assert.ok(eq?.kind === 'binary' && eq.op === '=');
    const sum = eq?.kind === 'binary' ? eq.left : null;
    assert.ok(sum?.kind === 'binary' && sum.op === '+' && sum.right.kind === 'binary' && sum.right.op === '*');
  });

  test('BETWEEN binds its own AND', () => {
    const expr = parseExpression('a BETWEEN 1 AND 5 AND b');
    assert.ok(expr.kind === 'binary' && expr.op === 'AND' && expr.left.kind === 'between');
  });

  test('parses NOT IN, NOT LIKE ... ESCAPE, IS NOT, NOTNULL', () => {
    assert.equal(parseExpression('a NOT IN (1, 2)').kind, 'in');
    const like = parseExpression("a NOT LIKE 'x!%' ESCAPE '!'");
    assert.ok(like.kind === 'like' && like.negated && like.escape !== null);
    const isNot = parseExpression('a IS NOT NULL');
    assert.ok(isNot.kind === 'binary' && isNot.op === 'IS NOT');
    const notNull = parseExpression('a NOTNULL');
    assert.ok(notNull.kind === 'binary' && notNull.op === 'IS NOT');
  });

  test('parses a CREATE TABLE with constraints', () => {
    const [statement] = parse(`
      CREATE TABLE IF NOT EXISTS people (
        id INTEGER PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        score DOUBLE PRECISION DEFAULT -1.5,
        team TEXT,
        UNIQUE (team, score)
      )`);
    assert.ok(statement?.kind === 'create_table');
    if (statement?.kind !== 'create_table') return;
    assert.equal(statement.ifNotExists, true);
    assert.deepEqual(statement.columns.map((c) => c.typeName), ['INTEGER', 'VARCHAR(255)', 'DOUBLE PRECISION', 'TEXT']);
    assert.equal(statement.columns[1]!.notNull, true);
    assert.equal(statement.columns[1]!.unique, true);
    assert.deepEqual(statement.constraints, [{ kind: 'unique', columns: ['team', 'score'] }]);
    assert.ok(statement.text.startsWith('CREATE TABLE IF NOT EXISTS people'));
  });

  test('parses several statements and skips empty ones', () => {
    const statements = parse(';; SELECT 1; ; INSERT INTO t VALUES (1), (2);');
    assert.deepEqual(statements.map((s) => s.kind), ['select', 'insert']);
  });

  test('SELECT clauses: DISTINCT, alias, ORDER BY, LIMIT a, b', () => {
    const [s] = parse('SELECT DISTINCT a AS x, b y FROM t AS u WHERE a > 1 ORDER BY 1 DESC, y LIMIT 5, 10');
    assert.ok(s?.kind === 'select');
    if (s?.kind !== 'select') return;
    assert.equal(s.distinct, true);
    assert.deepEqual(s.from, { table: 't', alias: 'u' });
    assert.deepEqual(s.columns.map((c) => (c.kind === 'expr' ? c.alias : null)), ['x', 'y']);
    assert.deepEqual(s.orderBy.map((o) => o.descending), [true, false]);
    assert.deepEqual(s.offset && s.offset.kind === 'literal' ? s.offset.value : null, 5n);
    assert.deepEqual(s.limit && s.limit.kind === 'literal' ? s.limit.value : null, 10n);
  });

  test('names features that are not built yet instead of a vague syntax error', () => {
    const cases: [string, RegExp][] = [
      ['SELECT * FROM a JOIN b ON a.id = b.id', /JOIN is not supported yet/],
      ['SELECT * FROM a, b', /joins .* not supported yet/],
      ['SELECT g FROM t GROUP BY g', /GROUP BY is not supported yet/],
      ['SELECT 1 UNION SELECT 2', /UNION\) is not supported yet/],
      ['SELECT (SELECT 1)', /scalar subqueries are not supported yet/],
      ['SELECT 1 WHERE 1 IN (SELECT 1)', /subqueries are not supported yet/],
      ['BEGIN', /transactions .* not supported yet/],
      ['CREATE INDEX i ON t(a)', /CREATE INDEX is not supported yet/],
      ['CREATE TABLE t (a INT CHECK (a > 0))', /CHECK constraints are not supported yet/],
      ['CREATE TABLE t (a INT REFERENCES u(id))', /foreign keys are not supported yet/],
      ['ALTER TABLE t ADD b', /ALTER TABLE is not supported yet/],
      ['EXPLAIN SELECT 1', /EXPLAIN is not supported yet/],
      ['WITH x AS (SELECT 1) SELECT * FROM x', /common table expressions/],
      ['SELECT ?', /bound parameters are not supported yet/],
    ];
    for (const [sql, message] of cases) assert.throws(() => parse(sql), message, sql);
  });

  test('syntax errors point at the offending token', () => {
    assert.throws(
      () => parse('SELECT a\nFROM t\nWHERE (a'),
      (error: unknown) => error instanceof SqlError && /expected "\)"/.test(error.message) && error.position?.line === 3,
    );
    assert.throws(() => parse('SELEC 1'), /syntax error near "SELEC"/);
    assert.throws(() => parse('INSERT INTO t VALUES (1), (1, 2)'), /same number of terms/);
  });
});
