# QuarryDB roadmap

The baseline is a working single-file SQL database. This list is what comes next. Each milestone
takes at least one full working session. Each has a bar that can be checked on the machine: a test
suite, a speed target, agreement with real SQLite, or files and tools that work with it.

The differential test against SQLite (`test/differential.test.ts`) is the backbone. Most
milestones extend its random SQL generator, so a new feature is checked against SQLite on
thousands of random queries, not only against hand-written examples.

Milestones are roughly in dependency order. 1 to 3 build the storage engine, 4 to 7 the query
language, 8 to 12 the rest.

---

## 1. Paged storage engine (B-tree on disk)

Replace the whole-file JSON snapshot with a real storage engine: a single file of fixed 4 KiB
pages, a page cache with LRU eviction, a B+tree per table keyed by rowid, overflow pages for large
rows, and a free-page list so space is reused after `DELETE`.

- **Done when:** the whole test suite passes against file-backed databases. A single-row `INSERT`
  into a 100,000-row file takes under 1 ms (today about 10 ms at 10,000 rows, growing with size).
  A 1,000,000-row table loads lazily: opening it does not read every row. A `quarry check`
  command verifies the B-tree invariants and the free list.
- **See it:** `npm run bench` in the terminal, before and after. `quarry check data/quarry.db`
  reports "ok".

## 2. Transactions, a write-ahead log and crash recovery

`BEGIN`, `COMMIT`, `ROLLBACK` and savepoints. Changes go to a write-ahead log with checksummed
frames, and checkpointing copies them into the main file. Opening a database replays committed
frames and discards torn ones.

- **Done when:** a crash-test harness runs thousands of random transactions in a child process
  and kills it with SIGKILL at random moments. After every kill, reopening shows exactly a prefix
  of the committed transactions: nothing half-applied, nothing committed lost. The integrity
  check passes every time.
- **See it:** the crash harness's summary in the terminal (runs, kills, recoveries, failures: 0).

## 3. Secondary indexes

`CREATE [UNIQUE] INDEX` and `DROP INDEX` as B-trees that stay in step with every `INSERT`,
`UPDATE` and `DELETE`. UNIQUE and PRIMARY KEY constraints move onto them. Equality and range
lookups (`=`, `<`, `BETWEEN`, `IN`) use the index.

- **Done when:** a point lookup on an indexed column of a 1,000,000-row table takes under 1 ms
  (today it is a full scan, about 10 ms at 50,000 rows). Index contents are verified by
  `quarry check`. The differential tests are unchanged, with indexes randomly added to scenarios.
- **See it:** `npm run bench` with the new index rows. The console shows indexes in the schema
  sidebar.

## 4. Joins

`INNER`, `LEFT`, `CROSS` and comma joins, `ON` and `USING`, table aliases and qualified columns
across several tables. Nested-loop joins first, then hash joins for equality conditions.

- **Done when:** the random SQL generator produces queries over two and three tables, and they
  agree with SQLite on thousands of scenarios. Joining the sample `books` and `authors` tables
  works in the console.
- **See it:** `SELECT a.name, count(*) ...` style queries in the console. Differential test output.

## 5. Aggregation

`GROUP BY`, `HAVING`, `count`, `sum`, `avg`, `min`, `max`, `total`, `group_concat`, and
`DISTINCT` inside aggregates. Includes SQLite's rules for bare columns and for `sum` on
integers versus reals.

- **Done when:** the generator covers grouped queries (with and without joins) and they agree
  with SQLite, including NULL groups, empty tables and integer overflow in `sum`.
- **See it:** the "Not supported yet" example in the console starts working.

## 6. Subqueries, set operations and CTEs

Scalar subqueries, `IN (SELECT ...)`, `EXISTS`, correlated subqueries, subqueries in `FROM`,
`UNION [ALL]`, `INTERSECT` and `EXCEPT`, and `WITH` (including `WITH RECURSIVE`).

- **Done when:** these agree with SQLite in the differential test. A recursive CTE produces a
  1,000-row number series and walks a made-up category tree.
- **See it:** example queries in the console. Differential test output.

## 7. Query planner and EXPLAIN

A cost-based planner that chooses between scans and indexes and picks the join order, using
table statistics collected by `ANALYZE`. `EXPLAIN QUERY PLAN` shows the chosen plan, and the
console draws it as a tree.

- **Done when:** a fixed benchmark of 20 join and filter queries over generated data runs at
  least 5 times faster in total than with the naive plan. Plan choices for key cases are covered
  by tests, and results are unchanged in the differential test.
- **See it:** the plan tree in the console. The benchmark table in the terminal.

## 8. Constraints and schema changes

`CHECK` constraints, `FOREIGN KEY` with `ON DELETE CASCADE / SET NULL / RESTRICT`,
`ALTER TABLE` (add, rename and drop a column, rename a table), `AUTOINCREMENT`,
`INSERT ... ON CONFLICT DO UPDATE` (upsert) and `RETURNING`.

- **Done when:** each feature has tests, and the differential test agrees with SQLite on random
  constraint-heavy scenarios. A database altered and reopened keeps its data and constraints.
- **See it:** constraint errors and `RETURNING` rows in the console.

## 9. Concurrent sessions (MVCC)

Several connections at once (the console server gives each browser tab its own session). Readers
see a consistent snapshot and never block writers. Write conflicts are detected.

- **Done when:** a stress test runs many concurrent sessions moving stock between made-up
  warehouses, and the total stock never changes. Every reader always sees a consistent snapshot.
- **See it:** the stress test summary in the terminal. Two console tabs with separate open
  transactions.

## 10. PostgreSQL wire protocol

A subset of the PostgreSQL frontend/backend protocol (startup, simple query, errors), so standard
tools can talk to QuarryDB.

- **Done when:** `psql -h 127.0.0.1 -p 5433` connects to QuarryDB, runs the seed script and
  queries, and shows results and errors correctly.
- **See it:** a `psql` session in the terminal.

## 11. Conformance with sqllogictest

A runner for the sqllogictest format, run over a slice of SQLite's public-domain sqllogictest
corpus, with a report page grouped by feature.

- **Done when:** the runner works and the report is generated. The pass rate on the chosen slice
  goes up milestone by milestone and is recorded in this file.
- **See it:** the HTML report opened in Chrome.

## 12. Console and tooling

Paging for large results, CSV import and export, a schema browser with indexes and constraints,
query timing history, and keyboard-driven editing. Also a `quarry dump` command that writes a
database as SQL, which real `sqlite3` can load.

- **Done when:** `quarry dump data/quarry.db | sqlite3 copy.db` produces a database with the same
  query results. Playwright tests click through the console with no console errors.
- **See it:** the console in Chrome. The `sqlite3` shell querying the dumped copy.

---

### Further ideas

Window functions (`row_number`, `rank`, running sums); a BLOB storage class; `COLLATE NOCASE`;
compiling queries to a bytecode virtual machine like SQLite's VDBE and measuring the speed-up;
full-text search.
