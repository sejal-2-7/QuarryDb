// Differential test: random statements run on QuarryDB and on real SQLite
// (through Python's sqlite3 module) must produce the same rows, the same
// storage classes and the same success/failure.
//
//   QUARRY_DIFF_SEED=7 QUARRY_DIFF_SCENARIOS=2000 npm test
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Database } from '../src/engine/database.js';
import { SqlError } from '../src/errors.js';
import type { SqlValue } from '../src/engine/values.js';
import { SqlGenerator } from './support/sqlgen.js';

type Tagged = ['n', null] | ['i', string] | ['r', number | string] | ['t', string];
type Outcome = { error: true } | { rows: Tagged[][] };

const REFERENCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'sqlite_reference.py');
const SEED = Number(process.env['QUARRY_DIFF_SEED'] ?? 20261215);
const SCENARIOS = Number(process.env['QUARRY_DIFF_SCENARIOS'] ?? 400);

function python(): string | null {
  for (const candidate of ['python3', 'python']) {
    const probe = spawnSync(candidate, ['-c', 'import sqlite3'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

function tag(value: SqlValue): Tagged {
  if (value === null) return ['n', null];
  if (typeof value === 'bigint') return ['i', value.toString()];
  if (typeof value === 'number') {
    if (value === Infinity) return ['r', 'Infinity'];
    if (value === -Infinity) return ['r', '-Infinity'];
    return ['r', value];
  }
  return ['t', value];
}

function runQuarry(statements: string[]): Outcome[] {
  const db = Database.open();
  return statements.map((sql) => {
    try {
      return { rows: db.query(sql).rows.map((row) => row.map(tag)) };
    } catch (error) {
      if (error instanceof SqlError) return { error: true };
      throw error;
    }
  });
}

function sameValue(a: Tagged, b: Tagged): boolean {
  if (a[0] !== b[0]) return false;
  if (a[0] === 'r' && typeof a[1] === 'number' && typeof b[1] === 'number') {
    return a[1] === b[1] || Math.abs(a[1] - b[1]) <= 1e-12 * Math.max(Math.abs(a[1]), Math.abs(b[1]));
  }
  if (a[0] === 't' && b[0] === 't' && a[1] !== b[1]) return sameLongRealText(a[1], b[1]);
  return a[1] === b[1];
}

/**
 * SQLite turns long REALs into text with x87 long-double arithmetic, so the
 * 17th significant digit can differ from QuarryDB's (which is exact). Treat two
 * texts as equal when both are such 16-17 digit renderings of almost the same number.
 */
function sameLongRealText(a: string, b: string): boolean {
  const real = /^-?\d+\.\d+(e[+-]\d+)?$/;
  if (!real.test(a) || !real.test(b)) return false;
  const significant = (t: string): number => t.split('e')[0]!.replace(/[-.]/g, '').replace(/^0+/, '').length;
  if (significant(a) < 16 || significant(b) < 16) return false;
  const x = Number(a);
  const y = Number(b);
  return Math.abs(x - y) <= 4 * Number.EPSILON * Math.max(Math.abs(x), Math.abs(y));
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  if ('error' in a || 'error' in b) return 'error' in a && 'error' in b;
  return (
    a.rows.length === b.rows.length &&
    a.rows.every((row, i) => row.length === b.rows[i]!.length && row.every((v, j) => sameValue(v, b.rows[i]![j]!)))
  );
}

const interpreter = python();

test('random statements agree with SQLite', { skip: interpreter === null ? 'python3 with sqlite3 not found' : false, timeout: 120_000 }, () => {
  const generator = new SqlGenerator(SEED);
  const scenarios = Array.from({ length: SCENARIOS }, () => generator.scenario());

  const reference = spawnSync(interpreter!, [REFERENCE], {
    input: JSON.stringify({ scenarios }),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = JSON.parse(reference.stdout) as { version: string; scenarios: Outcome[][] };

  let statements = 0;
  let selects = 0;
  scenarios.forEach((scenario, s) => {
    const actual = runQuarry(scenario);
    scenario.forEach((sql, i) => {
      statements++;
      if (sql.startsWith('SELECT') && !('error' in expected.scenarios[s]![i]!)) selects++;
      const want = expected.scenarios[s]![i]!;
      const got = actual[i]!;
      if (!sameOutcome(got, want)) {
        const context = scenario.slice(0, i + 1).join(';\n');
        assert.fail(
          `Mismatch with SQLite ${expected.version} (seed ${SEED}, scenario ${s}, statement ${i}).\n` +
            `Statements so far:\n${context};\n\nSQLite:   ${JSON.stringify(want)}\nQuarryDB: ${JSON.stringify(got)}`,
        );
      }
    });
  });
  // Guard against a generator that only produces errors.
  assert.ok(selects > statements / 3, `too few successful SELECTs (${selects} of ${statements})`);
});
