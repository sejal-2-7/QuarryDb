import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  affinityOf,
  applyAffinity,
  arithmetic,
  castTo,
  compareValues,
  formatReal,
  parseNumericText,
  toInteger,
  toNumeric,
} from '../src/engine/values.js';

describe('affinity', () => {
  test('follows SQLite rules for declared types', () => {
    assert.equal(affinityOf('INT'), 'INTEGER');
    assert.equal(affinityOf('BIGINT UNSIGNED'), 'INTEGER');
    assert.equal(affinityOf('VARCHAR(20)'), 'TEXT');
    assert.equal(affinityOf('CLOB'), 'TEXT');
    assert.equal(affinityOf('BLOB'), 'BLOB');
    assert.equal(affinityOf(''), 'BLOB');
    assert.equal(affinityOf('DOUBLE'), 'REAL');
    assert.equal(affinityOf('FLOATING POINT'), 'INTEGER'); // "POINT" contains INT, as in SQLite
    assert.equal(affinityOf('DECIMAL(10,2)'), 'NUMERIC');
    assert.equal(affinityOf('BOOLEAN'), 'NUMERIC');
  });

  test('converts values on the way into a column', () => {
    assert.equal(applyAffinity('42', 'INTEGER'), 42n);
    assert.equal(applyAffinity('4.0', 'INTEGER'), 4n);
    assert.equal(applyAffinity(4.5, 'INTEGER'), 4.5);
    assert.equal(applyAffinity('abc', 'INTEGER'), 'abc');
    assert.equal(applyAffinity(5n, 'TEXT'), '5');
    assert.equal(applyAffinity(5.0, 'TEXT'), '5.0');
    assert.equal(applyAffinity(5n, 'REAL'), 5);
    assert.equal(applyAffinity(' 7 ', 'NUMERIC'), 7n);
    assert.equal(applyAffinity('1e2', 'NUMERIC'), 100n);
    assert.equal(applyAffinity('7', 'BLOB'), '7');
  });
});

describe('numbers', () => {
  test('parse well-formed numeric text only', () => {
    assert.equal(parseNumericText('12'), 12n);
    assert.equal(parseNumericText(' -3.5 '), -3.5);
    assert.equal(parseNumericText('.5e1'), 5);
    assert.equal(parseNumericText('12abc'), null);
    assert.equal(parseNumericText('99999999999999999999'), 1e20);
  });

  test('arithmetic uses the numeric prefix of text', () => {
    assert.equal(toNumeric('12abc'), 12n);
    assert.equal(toNumeric('abc'), 0n);
    assert.equal(arithmetic('+', '3', 4n), 7n);
    assert.equal(arithmetic('+', '1e2', 0n), 100);
  });

  test('integer conversion keeps leading digits only', () => {
    assert.equal(toInteger('1e2'), 1n);
    assert.equal(toInteger(' -12.9x'), -12n);
    assert.equal(toInteger(1e30), 2n ** 63n - 1n);
    assert.equal(castTo('3.0', 'NUMERIC'), 3n);
    assert.equal(castTo(3.0, 'NUMERIC'), 3);
    assert.equal(castTo(-3.9, 'INTEGER'), -3n);
  });

  test('integer division, modulo and overflow behave like SQLite', () => {
    assert.equal(arithmetic('/', 7n, 2n), 3n);
    assert.equal(arithmetic('/', -7n, 2n), -3n);
    assert.equal(arithmetic('/', 7n, 0n), null);
    assert.equal(arithmetic('%', -7n, 3n), -1n);
    assert.equal(arithmetic('%', 5.5, 2n), 1);
    assert.equal(arithmetic('%', 7n, 0.5), null);
    assert.equal(arithmetic('+', 2n ** 63n - 1n, 1n), 9223372036854775808);
    assert.equal(arithmetic('*', null, 1n), null);
  });

  test('REALs are printed like SQLite prints them', () => {
    const cases: [number, string][] = [
      [1, '1.0'],
      [0.1, '0.1'],
      [-0, '0.0'],
      [100, '100.0'],
      [1e15, '1000000000000000.0'],
      [1e16, '10000000000000000.0'],
      [1e17, '1.0e+17'],
      [1e-4, '0.0001'],
      [1e-5, '1.0e-05'],
      [1.5e-7, '1.5e-07'],
      [0.1 + 0.2, '0.30000000000000004'],
      [2 / 3, '0.66666666666666663'],
      [1e100, '1.0e+100'],
      [Infinity, 'Inf'],
      [-Infinity, '-Inf'],
    ];
    for (const [value, text] of cases) assert.equal(formatReal(value), text, String(value));
  });
});

describe('ordering', () => {
  test('NULL < numbers < text, numbers compared exactly across classes', () => {
    const sorted = ['b', 2.5, null, 'a', 3n, -1n, 2n].sort(compareValues);
    assert.deepEqual(sorted, [null, -1n, 2n, 2.5, 3n, 'a', 'b']);
    assert.equal(compareValues(9007199254740993n, 9007199254740992), 1);
    assert.equal(compareValues(1n, 1.0), 0);
    assert.equal(compareValues('B', 'a'), -1); // binary order: uppercase first
  });
});
