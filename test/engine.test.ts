import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { Database } from '../src/engine/database.js';
import { SqlError } from '../src/errors.js';
import type { SqlValue } from '../src/engine/values.js';

let db: Database;

function rows(sql: string): SqlValue[][] {
  return db.query(sql).rows;
}

beforeEach(() => {
  db = Database.open();
  db.exec(`
    CREATE TABLE books (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      genre TEXT,
      price REAL,
      stock INTEGER DEFAULT 0,
      UNIQUE (title, genre)
    );
    INSERT INTO books (title, genre, price, stock) VALUES
      ('Paper Harbor', 'poetry', 12.5, 3),
      ('Copper Atlas', 'travel', 30, 0),
      ('Quiet Orchard', NULL, 8.25, 10),
      ('Winter Letters', 'poetry', 19.99, 1);
  `);
});

describe('INSERT', () => {
  test('assigns rowids and applies defaults and affinity', () => {
    db.exec("INSERT INTO books (title, price) VALUES ('Small Island', '15')");
    assert.deepEqual(rows("SELECT id, price, typeof(price), stock FROM books WHERE title = 'Small Island'"), [
      [5n, 15, 'real', 0n],
    ]);
  });

  test('accepts an explicit INTEGER PRIMARY KEY and continues after the largest', () => {
    db.exec("INSERT INTO books (id, title) VALUES (100, 'A'); INSERT INTO books (title) VALUES ('B')");
    assert.deepEqual(rows("SELECT id FROM books WHERE title IN ('A', 'B') ORDER BY id"), [[100n], [101n]]);
    assert.deepEqual(rows('SELECT rowid, oid, _rowid_ FROM books WHERE id = 100'), [[100n, 100n, 100n]]);
  });

  test('DEFAULT VALUES and column count checks', () => {
    db.exec('CREATE TABLE d (a INTEGER DEFAULT 7, b TEXT DEFAULT (1 + 1))');
    db.exec('INSERT INTO d DEFAULT VALUES');
    assert.deepEqual(rows('SELECT a, b FROM d'), [[7n, '2']]);
    assert.throws(() => db.exec('INSERT INTO d VALUES (1)'), /has 2 columns but 1 values/);
    assert.throws(() => db.exec('INSERT INTO d (a, nope) VALUES (1, 2)'), /no column named nope/);
  });

  test('enforces NOT NULL, UNIQUE and the primary key', () => {
    assert.throws(() => db.exec('INSERT INTO books (title) VALUES (NULL)'), /NOT NULL constraint failed: books.title/);
    assert.throws(
      () => db.exec("INSERT INTO books (title, genre) VALUES ('Paper Harbor', 'poetry')"),
      /UNIQUE constraint failed: books.title, books.genre/,
    );
    // NULLs never collide in a UNIQUE constraint.
    db.exec("INSERT INTO books (title, genre) VALUES ('Quiet Orchard', NULL)");
    assert.throws(() => db.exec("INSERT INTO books (id, title) VALUES (1, 'X')"), /UNIQUE constraint failed: books.id/);
    assert.throws(() => db.exec("INSERT INTO books (id, title) VALUES ('one', 'X')"), /datatype mismatch/);
  });

  test('a failing multi-row INSERT changes nothing', () => {
    assert.throws(() => db.exec("INSERT INTO books (title) VALUES ('ok 1'), ('ok 2'), (NULL)"), SqlError);
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id'), [[1n], [2n], [3n], [4n]]);
    // And the next rowid is not burned by the failed statement.
    db.exec("INSERT INTO books (title) VALUES ('next')");
    assert.deepEqual(rows("SELECT id FROM books WHERE title = 'next'"), [[5n]]);
  });

  test('a composite or non-INTEGER primary key is a unique constraint, not the rowid', () => {
    db.exec("CREATE TABLE k (code TEXT PRIMARY KEY, n INT); INSERT INTO k VALUES ('a', 1)");
    assert.throws(() => db.exec("INSERT INTO k VALUES ('a', 2)"), /UNIQUE constraint failed: k.code/);
    assert.deepEqual(rows('SELECT rowid, code FROM k'), [[1n, 'a']]);
    db.exec('CREATE TABLE p (a INT, b INT, PRIMARY KEY (a, b)); INSERT INTO p VALUES (1, 1), (1, 2)');
    assert.throws(() => db.exec('INSERT INTO p VALUES (1, 2)'), /UNIQUE constraint failed: p.a, p.b/);
  });
});

describe('SELECT', () => {
  test('WHERE, ORDER BY and LIMIT/OFFSET', () => {
    assert.deepEqual(rows("SELECT title FROM books WHERE genre = 'poetry' ORDER BY price DESC"), [
      ['Winter Letters'],
      ['Paper Harbor'],
    ]);
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id LIMIT 2 OFFSET 1'), [[2n], [3n]]);
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id LIMIT -1 OFFSET 3'), [[4n]]);
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id LIMIT 1, 2'), [[2n], [3n]]);
  });

  test('ORDER BY a column number, an alias or an expression; NULLs sort first', () => {
    assert.deepEqual(rows('SELECT genre FROM books ORDER BY 1'), [[null], ['poetry'], ['poetry'], ['travel']]);
    assert.deepEqual(rows('SELECT price * stock AS value FROM books ORDER BY value DESC LIMIT 2'), [[82.5], [37.5]]);
    assert.deepEqual(rows('SELECT title FROM books ORDER BY length(title), title LIMIT 1'), [['Copper Atlas']]);
    assert.throws(() => db.exec('SELECT title FROM books ORDER BY 2'), /1st ORDER BY term out of range/);
  });

  test('*, table.*, aliases and column names', () => {
    const result = db.query('SELECT b.*, price * 2, title AS name FROM books AS b WHERE b.id = 1');
    assert.deepEqual(result.columns, ['id', 'title', 'genre', 'price', 'stock', 'price * 2', 'name']);
    assert.deepEqual(result.rows, [[1n, 'Paper Harbor', 'poetry', 12.5, 3n, 25, 'Paper Harbor']]);
    assert.throws(() => db.exec('SELECT books.title FROM books AS b'), /no such column: books.title/);
  });

  test('DISTINCT and SELECT without FROM', () => {
    assert.deepEqual(rows('SELECT DISTINCT genre FROM books ORDER BY genre'), [[null], ['poetry'], ['travel']]);
    assert.deepEqual(rows("SELECT 1 + 1, 'a' || 'b', NULL IS NULL, 5 BETWEEN 1 AND 9"), [[2n, 'ab', 1n, 1n]]);
    assert.throws(() => db.exec('SELECT *'), /no tables specified/);
  });

  test('three-valued logic in WHERE', () => {
    assert.deepEqual(rows("SELECT id FROM books WHERE genre <> 'poetry' ORDER BY id"), [[2n]]);
    assert.deepEqual(rows("SELECT id FROM books WHERE NOT (genre = 'poetry') OR genre IS NULL ORDER BY id"), [[2n], [3n]]);
    assert.deepEqual(rows('SELECT id FROM books WHERE genre IN (NULL) ORDER BY id'), []);
  });

  test('LIKE is case-insensitive for ASCII and supports ESCAPE', () => {
    assert.deepEqual(rows("SELECT id FROM books WHERE title LIKE '%LETTERS' ORDER BY id"), [[4n]]);
    assert.deepEqual(rows("SELECT '10%' LIKE '10!%' ESCAPE '!', '10x' LIKE '10!%' ESCAPE '!', 'abc' LIKE 'a_c'"), [[1n, 0n, 1n]]);
    assert.throws(() => db.exec("SELECT 'a' LIKE 'a' ESCAPE 'xy'"), /single character/);
  });

  test('scalar functions', () => {
    assert.deepEqual(
      rows("SELECT upper('abc'), length('héllo'), substr('hello', -3, 2), replace('aaa', 'a', 'b'), round(2.5), round(1.2345, 2), coalesce(NULL, NULL, 3), nullif(4, 4), typeof(1.0), instr('hello', 'll'), iif(0, 'y', 'n'), max(1, 5, 3), min('b', 'a')"),
      [['ABC', 5n, 'll', 'bbb', 3, 1.23, 3n, null, 'real', 3n, 'n', 5n, 'a']],
    );
    assert.throws(() => db.exec('SELECT nope(1)'), /no such function: nope/);
    assert.throws(() => db.exec('SELECT abs(1, 2)'), /wrong number of arguments/);
    assert.throws(() => db.exec('SELECT count(*) FROM books'), /aggregate functions .* not supported yet/);
  });

  test('CAST and CASE', () => {
    assert.deepEqual(
      rows("SELECT CAST('12.7' AS INTEGER), CAST(3 AS TEXT), CAST('x' AS REAL), CASE 2 WHEN 1 THEN 'one' WHEN 2 THEN 'two' END, CASE WHEN NULL THEN 1 ELSE 0 END"),
      [[12n, '3', 0, 'two', 0n]],
    );
  });

  test('comparisons apply column affinity like SQLite', () => {
    db.exec("CREATE TABLE m (i INTEGER, t TEXT); INSERT INTO m VALUES (5, '5')");
    assert.deepEqual(rows("SELECT i = '5', t = 5, i = t, '5' = 5 FROM m"), [[1n, 1n, 1n, 0n]]);
  });

  test('errors name the missing table or column', () => {
    assert.throws(() => db.exec('SELECT * FROM nope'), /no such table: nope/);
    assert.throws(() => db.exec('SELECT nope FROM books'), /no such column: nope/);
    assert.throws(() => db.exec('SELECT 1 LIMIT 1.5'), /datatype mismatch in LIMIT/);
  });
});

describe('UPDATE and DELETE', () => {
  test('UPDATE sees the old row in every assignment and reports changes', () => {
    db.exec('CREATE TABLE s (a INT, b INT); INSERT INTO s VALUES (1, 2)');
    const result = db.query('UPDATE s SET a = b, b = a');
    assert.equal(result.changes, 1);
    assert.deepEqual(rows('SELECT a, b FROM s'), [[2n, 1n]]);
  });

  test('UPDATE can move a row to a new INTEGER PRIMARY KEY', () => {
    db.exec('UPDATE books SET id = 50 WHERE id = 2');
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id'), [[1n], [3n], [4n], [50n]]);
    assert.throws(() => db.exec('UPDATE books SET id = 1 WHERE id = 3'), /UNIQUE constraint failed: books.id/);
  });

  test('a failing UPDATE is rolled back completely', () => {
    assert.throws(() => db.exec("UPDATE books SET title = 'Same', genre = 'x'"), /UNIQUE constraint failed/);
    assert.deepEqual(rows('SELECT title FROM books ORDER BY id'), [
      ['Paper Harbor'],
      ['Copper Atlas'],
      ['Quiet Orchard'],
      ['Winter Letters'],
    ]);
  });

  test('DELETE with and without WHERE', () => {
    assert.equal(db.query('DELETE FROM books WHERE stock = 0').changes, 1);
    assert.deepEqual(rows('SELECT id FROM books ORDER BY id'), [[1n], [3n], [4n]]);
    assert.equal(db.query('DELETE FROM books').changes, 3);
    assert.deepEqual(rows('SELECT * FROM books'), []);
    db.exec("INSERT INTO books (title) VALUES ('fresh')");
    assert.deepEqual(rows('SELECT id FROM books'), [[1n]]);
  });
});

describe('tables', () => {
  test('CREATE/DROP with IF [NOT] EXISTS and schema()', () => {
    db.exec('CREATE TABLE IF NOT EXISTS books (x)');
    assert.throws(() => db.exec('CREATE TABLE books (x)'), /table books already exists/);
    assert.throws(() => db.exec('CREATE TABLE BOOKS (x)'), /already exists/);
    db.exec('DROP TABLE books; DROP TABLE IF EXISTS books');
    assert.throws(() => db.exec('DROP TABLE books'), /no such table: books/);
    db.exec('CREATE TABLE a (x INTEGER PRIMARY KEY, y TEXT NOT NULL)');
    assert.deepEqual(db.schema(), [
      {
        name: 'a',
        sql: 'CREATE TABLE a (x INTEGER PRIMARY KEY, y TEXT NOT NULL)',
        rowCount: 0,
        columns: [
          { name: 'x', type: 'INTEGER', notNull: false, primaryKey: true },
          { name: 'y', type: 'TEXT', notNull: true, primaryKey: false },
        ],
      },
    ]);
  });

  test('rejects bad table definitions', () => {
    assert.throws(() => db.exec('CREATE TABLE t (a, A)'), /duplicate column name: A/);
    assert.throws(() => db.exec('CREATE TABLE t (a PRIMARY KEY, b PRIMARY KEY)'), /more than one primary key/);
    assert.throws(() => db.exec('CREATE TABLE t (a, UNIQUE (b))'), /no such column: b/);
    assert.throws(() => db.exec('CREATE TABLE t (a DEFAULT (b))'), /must be a constant/);
  });

  test('a script stops at the first failing statement but keeps earlier ones', () => {
    assert.throws(() => db.exec("INSERT INTO books (title) VALUES ('kept'); SELECT nope FROM books; INSERT INTO books (title) VALUES ('skipped')"));
    assert.deepEqual(rows("SELECT title FROM books WHERE title IN ('kept', 'skipped')"), [['kept']]);
  });
});

describe('randomized property: undo restores the exact table', () => {
  test('failed statements never leave a trace', () => {
    let seed = 99;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    db.exec('CREATE TABLE r (id INTEGER PRIMARY KEY, k INT UNIQUE, v TEXT NOT NULL)');
    for (let i = 0; i < 300; i++) {
      const before = JSON.stringify(rows('SELECT id, k, v FROM r ORDER BY id'), (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
      const k = Math.floor(random() * 40);
      const statements = [
        `INSERT INTO r (k, v) VALUES (${k}, 'v${i}'), (${(k + 1) % 40}, ${random() < 0.2 ? 'NULL' : `'w${i}'`})`,
        `UPDATE r SET k = k + ${Math.floor(random() * 3)} WHERE k > ${k}`,
        `DELETE FROM r WHERE k = ${k}`,
        `UPDATE r SET id = ${Math.floor(random() * 30)} WHERE k = ${k}`,
      ];
      const sql = statements[Math.floor(random() * statements.length)]!;
      try {
        db.exec(sql);
      } catch (error) {
        assert.ok(error instanceof SqlError, String(error));
        const after = JSON.stringify(rows('SELECT id, k, v FROM r ORDER BY id'), (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
        assert.equal(after, before, `failed statement changed data: ${sql}`);
      }
    }
  });
});
