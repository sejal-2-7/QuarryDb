import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Database } from '../src/engine/database.js';
import { formatCsv, formatTable } from '../src/format.js';
import { isCompleteStatement } from '../src/shell.js';

const dir = mkdtempSync(join(tmpdir(), 'quarry-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

describe('persistence', () => {
  test('data survives closing and reopening, with exact types', () => {
    const path = join(dir, 'types.db');
    const db = Database.open(path);
    db.exec(`
      CREATE TABLE v (id INTEGER PRIMARY KEY, big INTEGER, r REAL, t TEXT, n);
      INSERT INTO v VALUES (7, 9223372036854775807, 1.0, 'it''s', NULL);
      INSERT INTO v (big, r, t, n) VALUES (-9223372036854775808, 1e308 * 10, '', 'x');
    `);
    db.close();

    const reopened = Database.open(path);
    assert.deepEqual(reopened.query('SELECT id, big, r, typeof(r), t, n FROM v ORDER BY id').rows, [
      [7n, 9223372036854775807n, 1, 'real', "it's", null],
      [8n, -9223372036854775808n, Infinity, 'real', '', 'x'],
    ]);
    assert.equal(reopened.schema()[0]!.sql, 'CREATE TABLE v (id INTEGER PRIMARY KEY, big INTEGER, r REAL, t TEXT, n)');
    // Constraints are rebuilt on load.
    assert.throws(() => reopened.exec('INSERT INTO v (id) VALUES (7)'), /UNIQUE constraint failed/);
  });

  test('a failed statement does not touch the file', () => {
    const path = join(dir, 'atomic.db');
    const db = Database.open(path);
    db.exec('CREATE TABLE a (x NOT NULL); INSERT INTO a VALUES (1)');
    const before = readFileSync(path, 'utf8');
    assert.throws(() => db.exec('INSERT INTO a VALUES (2), (NULL)'));
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  });

  test('SELECT never writes, and a new database only appears on the first write', () => {
    const path = join(dir, 'lazy.db');
    const db = Database.open(path);
    db.exec('SELECT 1');
    assert.equal(existsSync(path), false);
    db.exec('CREATE TABLE z (a)');
    assert.equal(existsSync(path), true);
  });

  test('refuses files that are not QuarryDB databases', () => {
    const path = join(dir, 'junk.db');
    writeFileSync(path, 'hello');
    assert.throws(() => Database.open(path), /not a QuarryDB database/);
    writeFileSync(path, JSON.stringify({ format: 'quarrydb-snapshot', version: 99, tables: [] }));
    assert.throws(() => Database.open(path), /unsupported QuarryDB file version 99/);
    writeFileSync(path, JSON.stringify({ format: 'quarrydb-snapshot', version: 1, tables: [{ sql: 'CREATE TABLE t (a)', rows: [['1']] }] }));
    assert.throws(() => Database.open(path), /corrupt/);
  });
});

describe('shell', () => {
  test('knows when a statement is complete', () => {
    assert.equal(isCompleteStatement('SELECT 1'), false);
    assert.equal(isCompleteStatement('SELECT 1;'), true);
    assert.equal(isCompleteStatement("SELECT ';"), false);
    assert.equal(isCompleteStatement('SELECT 1; -- comment'), true);
    assert.equal(isCompleteStatement('/* SELECT 1; '), false);
  });

  test('formats tables and CSV', () => {
    assert.equal(
      formatTable(['a', 'name'], [[1n, 'x'], [null, 'longer']]),
      ['+------+--------+', '| a    | name   |', '+------+--------+', '|    1 | x      |', '| NULL | longer |', '+------+--------+'].join('\n'),
    );
    assert.equal(formatCsv(['a', 'b'], [[1.5, 'x,"y"'], [null, 'z']]), 'a,b\n1.5,"x,""y"""\n,z');
  });

  test('the CLI runs -c, reads piped SQL and exits non-zero on errors', () => {
    const path = join(dir, 'cli.db');
    const created = spawnSync(process.execPath, [CLI, path, '-c', "CREATE TABLE t (a); INSERT INTO t VALUES ('hi')"], { encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    const piped = spawnSync(process.execPath, [CLI, path], { input: 'SELECT a FROM t;', encoding: 'utf8' });
    assert.match(piped.stdout, /\| hi \|/);
    const failed = spawnSync(process.execPath, [CLI, path, '-c', 'SELECT nope FROM t'], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /Error: no such column: nope/);
  });
});
