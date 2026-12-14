# QuarryDB

A small relational database written from scratch in TypeScript: a SQL parser,
an expression engine that follows SQLite's type rules, constraint checking,
atomic statements, persistence to a file, an interactive shell and a local web
console. It has no runtime dependencies and runs fully offline on Node.js.

QuarryDB's behaviour is checked against real SQLite. A differential test
generates thousands of random statements, runs them on both engines and
requires the same rows, the same storage classes and the same errors.

![The QuarryDB web console showing a query over the sample bookshop data](docs/console.png)

## What works today

- **SQL:** `CREATE TABLE` / `DROP TABLE` (with `IF [NOT] EXISTS`), `INSERT` (multi-row, column
  lists, `DEFAULT VALUES`), `SELECT` (`DISTINCT`, `*` and `t.*`, aliases, `WHERE`,
  `ORDER BY` with column numbers, aliases or expressions, `LIMIT`/`OFFSET`), `UPDATE` and `DELETE`.
- **Expressions:** arithmetic, `||`, comparisons, `IS [NOT]`, `AND`/`OR`/`NOT` with three-valued
  logic, `[NOT] BETWEEN`, `[NOT] IN (list)`, `[NOT] LIKE ... ESCAPE`, `CASE`, `CAST`, and the
  scalar functions `abs coalesce ifnull iif instr length lower ltrim max min nullif replace round
  rtrim substr trim typeof upper`.
- **SQLite's value model:** NULL, 64-bit INTEGER, REAL and TEXT storage classes, column type
  affinity, comparison affinity rules, integer overflow to REAL, and SQLite's text forms of numbers.
- **Constraints:** `NOT NULL`, `UNIQUE`, `PRIMARY KEY` (single or composite), and
  `INTEGER PRIMARY KEY` as an alias for the rowid. `DEFAULT` values.
- **Atomic statements:** every statement either fully applies or leaves no trace. An undo log
  reverses partial work, so a failed multi-row `INSERT` or `UPDATE` changes nothing.
- **Persistence:** a database file is replaced atomically (written to a temporary file, flushed
  with `fsync`, then renamed) after every statement that changes data.
- **Clear errors:** messages name the table, column or constraint, and syntax errors give the
  line and column. Features that are planned but not built yet fail with
  "... is not supported yet" rather than a vague syntax error.
- **Shell:** `quarry [file]` with multi-line input, `.tables`, `.schema`, `.mode table|csv`,
  `.timer`, `.read`, plus `-c SQL` and piped input for scripts.
- **Web console:** a local page with a SQL editor, a schema sidebar, example queries, query
  history and typed result tables. It is served by a small `node:http` server on 127.0.0.1.

What is **not** built yet (joins, `GROUP BY` and aggregates, subqueries, indexes, transactions,
a page-based storage engine and more) is laid out as milestones in [ROADMAP.md](ROADMAP.md).

## Quick start

Requires Node.js 20 or newer. The only dependencies are the TypeScript compiler and Node's type
definitions, used at build time.

```sh
npm install          # dev dependencies only: typescript, @types/node
npm run build        # compiles to dist/
npm run seed         # creates data/quarry.db with a made-up bookshop (40 authors, 240 books)
npm start            # web console at http://127.0.0.1:4280/
```

Options: `node dist/src/serve.js --db FILE --port PORT` (use `--db :memory:` for a throwaway database).

The shell:

```sh
$ npm run shell -- data/quarry.db
QuarryDB 0.1.0 — data/quarry.db
Type .help for help.
quarry> SELECT title, price FROM books
   ...> WHERE genre = 'poetry' AND price < 8 ORDER BY price;
+--------------------------------+-------+
| title                          | price |
+--------------------------------+-------+
| The Golden River               |  5.96 |
| The Endless River              |  6.37 |
| Lantern of the Quiet Bridge    |  6.66 |
| Clockmaker of the Golden River |   6.8 |
| River of the Winter Archive    |  7.45 |
+--------------------------------+-------+
(5 rows)

$ node dist/src/cli.js data/quarry.db -c "SELECT count(*) FROM books"
Error: aggregate functions like count() are not supported yet
```

As a library:

```ts
import { Database } from './dist/src/index.js';

const db = Database.open('data/app.db'); // or Database.open() for in-memory
db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`);
db.exec(`INSERT INTO notes (body) VALUES ('first'), ('second')`);
const { columns, rows } = db.query('SELECT id, body FROM notes ORDER BY id DESC');
// columns: ['id', 'body'], rows: [[2n, 'second'], [1n, 'first']]  (INTEGERs are bigint)
```

## Tests

```sh
npm test             # build, then run every test with node --test
npm run typecheck    # strict TypeScript, no emit
npm run bench        # baseline speed numbers
```

The suite has unit tests for the lexer, parser, value rules, engine, persistence, shell and HTTP
server, plus two randomized tests:

- **Differential test against SQLite** (`test/differential.test.ts`). It builds 400 random
  scenarios by default. Each scenario creates a table, inserts mixed-type rows, then runs random
  `SELECT`, `UPDATE`, `DELETE` and `INSERT` statements on QuarryDB and on SQLite (through
  Python's built-in `sqlite3` module). The rows, storage classes and success or failure of every
  statement must match. You can run more scenarios with another seed:
  `QUARRY_DIFF_SEED=7 QUARRY_DIFF_SCENARIOS=3000 node --test dist/test/differential.test.js`.
  The test is skipped if `python3` is not available.
- **Undo property test.** Hundreds of random statements, many of them violating constraints;
  any statement that fails must leave the table exactly as it was.

## Baseline performance

`npm run bench` (Node 22, in memory unless noted):

| Operation | Time |
|---|---|
| Insert 50,000 rows (batches of 500) | ~300 ms |
| Point lookup `WHERE id = ?` (full scan: no indexes yet) | ~10 ms |
| Filter on a non-key column | ~10 ms |
| `ORDER BY price DESC LIMIT 10` over 50,000 rows | ~40 ms |
| File: single-row `INSERT` into a 10,000-row database | ~10 ms (rewrites the whole file) |

These numbers are the starting points for the roadmap's speed targets.

## How it is built

```
src/
  sql/lexer.ts         tokens, with source offsets for error positions
  sql/parser.ts        recursive-descent parser producing the AST in sql/ast.ts
  engine/values.ts     storage classes, affinity, comparison, arithmetic, number formatting
  engine/expressions.ts  compiles expressions to closures; resolves columns once, up front
  engine/functions.ts  scalar functions
  engine/table.ts      in-memory rows keyed by rowid, unique constraints, undo log
  engine/database.ts   runs statements; statement atomicity; snapshot persistence
  engine/storage.ts    atomic snapshot file format
  shell.ts, cli.ts     the interactive shell
  server.ts, serve.ts  the web console backend
web/                   console page (TypeScript compiled for the browser, system fonts only)
test/                  node:test suites, SQLite reference runner, random SQL generator
scripts/               sample data seeder and benchmark
```

Expressions are compiled once per statement into closures. Unknown columns and functions fail
before any row is touched, even on an empty table. Writes record an undo entry for each change.
The statement either commits by writing the snapshot, or it replays the undo log in reverse.

The web server binds to 127.0.0.1 only. It accepts only the expected `Host` header (against DNS
rebinding) and refuses cross-origin `POST`s (against CSRF). It serves a fixed list of files rather
than mapping URLs onto the disk, limits request size and result rows, and sends a strict
Content-Security-Policy. The page builds every element with `textContent`, never `innerHTML`.

## Differences from SQLite

QuarryDB aims to match SQLite's results, quirks included (for example, a non-INTEGER
`PRIMARY KEY` column accepts NULL, and `CAST('1e2' AS INTEGER)` is 1). Known differences today:

- No BLOB storage class yet, and `lower`/`upper` are ASCII-only (as in SQLite without ICU).
- A REAL that needs 16 or 17 significant digits can differ from SQLite in its last digit when
  turned into text. SQLite uses x87 long-double arithmetic for this; QuarryDB uses exact
  conversion.
- Unsupported features fail with a "not supported yet" error instead of running.

## License

MIT. See [LICENSE](LICENSE). All sample data is invented.
