import { SqlError } from '../errors.js';
import type {
  CreateTableStatement,
  DeleteStatement,
  DropTableStatement,
  InsertStatement,
  SelectStatement,
  Statement,
  UpdateStatement,
} from '../sql/ast.js';
import { parse } from '../sql/parser.js';
import { compileExpression, evaluateConstant, type Compiled, type RowView, type Scope } from './expressions.js';
import {
  decodeValue,
  encodeValue,
  readSnapshot,
  writeSnapshotAtomically,
  FORMAT_NAME,
  FORMAT_VERSION,
  type Snapshot,
} from './storage.js';
import { Table, type UndoLog } from './table.js';
import { applyAffinity, compareValues, rowKey, truthy, type SqlValue } from './values.js';

export interface StatementResult {
  kind: Statement['kind'];
  /** Output column names (empty for statements that return no rows). */
  columns: string[];
  rows: SqlValue[][];
  /** Rows inserted, updated or deleted. */
  changes: number;
}

export interface ColumnInfo {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
}

export interface TableInfo {
  name: string;
  sql: string;
  rowCount: number;
  columns: ColumnInfo[];
}

export const MEMORY = ':memory:';

/**
 * A QuarryDB database: a set of tables plus the code that runs statements
 * against them. Every statement is atomic: if it fails, nothing it did stays.
 */
export class Database {
  private readonly tables = new Map<string, Table>();
  private closed = false;

  private constructor(readonly path: string) {}

  /** Opens (or prepares to create) a database file. Use ":memory:" for a throwaway database. */
  static open(path: string = MEMORY): Database {
    const db = new Database(path);
    if (path !== MEMORY) {
      const snapshot = readSnapshot(path);
      if (snapshot) db.load(snapshot);
    }
    return db;
  }

  close(): void {
    this.closed = true;
  }

  /** Runs every statement in `sql` and returns one result per statement. */
  exec(sql: string): StatementResult[] {
    if (this.closed) throw new SqlError('database is closed');
    const statements = parse(sql);
    const results: StatementResult[] = [];
    for (const statement of statements) results.push(this.run(statement));
    return results;
  }

  /** Runs `sql` and returns the result of its last statement. */
  query(sql: string): StatementResult {
    const results = this.exec(sql);
    const last = results[results.length - 1];
    if (!last) throw new SqlError('no statement to run');
    return last;
  }

  /** Describes every table, for shells and the web console. */
  schema(): TableInfo[] {
    return [...this.tables.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        name: t.name,
        sql: t.sql,
        rowCount: t.rowCount,
        columns: t.columns.map((c) => ({
          name: c.name,
          type: c.typeName,
          notNull: c.notNull,
          primaryKey: c.primaryKey,
        })),
      }));
  }

  // ---- statement dispatch --------------------------------------------------

  private run(statement: Statement): StatementResult {
    if (statement.kind === 'select') return this.select(statement);

    const undo: UndoLog = [];
    try {
      const result = this.write(statement, undo);
      this.persist();
      return result;
    } catch (error) {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
      throw error;
    }
  }

  private write(statement: Exclude<Statement, SelectStatement>, undo: UndoLog): StatementResult {
    switch (statement.kind) {
      case 'create_table':
        return this.createTable(statement, undo);
      case 'drop_table':
        return this.dropTable(statement, undo);
      case 'insert':
        return this.insert(statement, undo);
      case 'update':
        return this.update(statement, undo);
      case 'delete':
        return this.delete(statement, undo);
    }
  }

  private table(name: string): Table {
    const table = this.tables.get(name.toLowerCase());
    if (!table) throw new SqlError(`no such table: ${name}`);
    return table;
  }

  private scopeFor(table: Table, alias: string | null = null): Scope {
    return {
      reference: alias ?? table.name,
      columns: table.columns.map((c) => ({ name: c.name, affinity: c.affinity })),
      rowidColumn: table.rowidColumn,
    };
  }

  // ---- DDL -----------------------------------------------------------------

  private createTable(statement: CreateTableStatement, undo: UndoLog): StatementResult {
    const key = statement.name.toLowerCase();
    const done: StatementResult = { kind: statement.kind, columns: [], rows: [], changes: 0 };
    if (this.tables.has(key)) {
      if (statement.ifNotExists) return done;
      throw new SqlError(`table ${statement.name} already exists`);
    }
    if (key.startsWith('quarry_')) throw new SqlError('table names starting with "quarry_" are reserved');
    const table = new Table(statement);
    for (const column of table.columns) {
      if (column.defaultValue) evaluateConstant(column.defaultValue, `default value of column ${column.name}`);
    }
    this.tables.set(key, table);
    undo.push(() => this.tables.delete(key));
    return done;
  }

  private dropTable(statement: DropTableStatement, undo: UndoLog): StatementResult {
    const key = statement.name.toLowerCase();
    const table = this.tables.get(key);
    const done: StatementResult = { kind: statement.kind, columns: [], rows: [], changes: 0 };
    if (!table) {
      if (statement.ifExists) return done;
      throw new SqlError(`no such table: ${statement.name}`);
    }
    this.tables.delete(key);
    undo.push(() => this.tables.set(key, table));
    return done;
  }

  // ---- DML -----------------------------------------------------------------

  private insert(statement: InsertStatement, undo: UndoLog): StatementResult {
    const table = this.table(statement.table);
    let targets: number[];
    if (statement.columns === null) {
      targets = table.columns.map((_, i) => i);
    } else {
      targets = statement.columns.map((name) => {
        const i = table.columnIndex(name);
        if (i === -1) throw new SqlError(`table ${table.name} has no column named ${name}`);
        return i;
      });
      if (new Set(targets).size !== targets.length) throw new SqlError('a column was listed more than once');
    }

    // Compile every value first so errors (like unknown columns) fail before any change.
    const rows = statement.rows.map((row) => {
      if (row.length !== targets.length) {
        throw new SqlError(
          statement.columns === null
            ? `table ${table.name} has ${table.columns.length} columns but ${row.length} values were supplied`
            : `${row.length} values for ${targets.length} columns`,
        );
      }
      return row.map((e) => compileExpression(e, null));
    });

    for (const row of rows) {
      const values: SqlValue[] = table.columns.map((c) =>
        c.defaultValue ? evaluateConstant(c.defaultValue, `default value of column ${c.name}`) : null,
      );
      row.forEach((compiled, i) => {
        values[targets[i]!] = compiled.evaluate(null);
      });
      for (let i = 0; i < values.length; i++) values[i] = applyAffinity(values[i]!, table.columns[i]!.affinity);

      let rowid: bigint;
      if (table.rowidColumn !== -1 && values[table.rowidColumn] !== null) {
        rowid = this.rowidValue(values[table.rowidColumn]!);
      } else {
        rowid = table.nextRowid();
      }
      if (table.rowidColumn !== -1) values[table.rowidColumn] = rowid;
      table.insert(rowid, values, undo);
    }
    return { kind: statement.kind, columns: [], rows: [], changes: rows.length };
  }

  private rowidValue(value: SqlValue): bigint {
    if (typeof value === 'bigint') return value;
    throw new SqlError('datatype mismatch');
  }

  private matchingRows(table: Table, where: Compiled | null): RowView[] {
    const matches: RowView[] = [];
    for (const row of table.scan()) {
      if (where === null || truthy(where.evaluate(row)) === true) matches.push(row);
    }
    return matches;
  }

  private update(statement: UpdateStatement, undo: UndoLog): StatementResult {
    const table = this.table(statement.table);
    const scope = this.scopeFor(table);
    const where = statement.where ? compileExpression(statement.where, scope) : null;
    const assignments = statement.assignments.map((a) => {
      const index = table.columnIndex(a.column);
      if (index === -1) throw new SqlError(`no such column: ${a.column}`);
      return { index, value: compileExpression(a.value, scope) };
    });

    const matches = this.matchingRows(table, where);
    for (const row of matches) {
      const values = [...row.values];
      // Every assignment sees the row as it was before the UPDATE.
      for (const { index, value } of assignments) {
        values[index] = applyAffinity(value.evaluate(row), table.columns[index]!.affinity);
      }
      let rowid = row.rowid;
      if (table.rowidColumn !== -1) {
        const v = values[table.rowidColumn]!;
        rowid = v === null ? table.nextRowid() : this.rowidValue(v);
        values[table.rowidColumn] = rowid;
      }
      table.update(row.rowid, rowid, values, undo);
    }
    return { kind: statement.kind, columns: [], rows: [], changes: matches.length };
  }

  private delete(statement: DeleteStatement, undo: UndoLog): StatementResult {
    const table = this.table(statement.table);
    const where = statement.where ? compileExpression(statement.where, this.scopeFor(table)) : null;
    const matches = this.matchingRows(table, where);
    for (const row of matches) table.remove(row.rowid, undo);
    return { kind: statement.kind, columns: [], rows: [], changes: matches.length };
  }

  // ---- SELECT --------------------------------------------------------------

  private select(statement: SelectStatement): StatementResult {
    const table = statement.from ? this.table(statement.from.table) : null;
    const scope = table ? this.scopeFor(table, statement.from!.alias) : null;

    // Expand * and t.* into concrete columns.
    const outputs: { name: string; compiled: Compiled }[] = [];
    for (const column of statement.columns) {
      if (column.kind === 'expr') {
        outputs.push({ name: column.alias ?? (column.expr.kind === 'column' ? column.expr.name : column.text), compiled: compileExpression(column.expr, scope) });
        continue;
      }
      if (!table || !scope) throw new SqlError('no tables specified');
      if (column.kind === 'table_star' && column.table.toLowerCase() !== scope.reference.toLowerCase()) {
        throw new SqlError(`no such table: ${column.table}`);
      }
      table.columns.forEach((c) => {
        outputs.push({ name: c.name, compiled: compileExpression({ kind: 'column', table: null, name: c.name, start: 0, end: 0 }, scope) });
      });
    }

    const where = statement.where ? compileExpression(statement.where, scope) : null;

    // ORDER BY terms: a column number, an output alias, or any expression.
    const ordering = statement.orderBy.map((term, position) => {
      const expr = term.expr;
      if (expr.kind === 'literal' && typeof expr.value === 'bigint') {
        const n = Number(expr.value);
        if (n < 1 || n > outputs.length) {
          throw new SqlError(`${ordinal(position + 1)} ORDER BY term out of range - should be between 1 and ${outputs.length}`);
        }
        return { output: n - 1, compiled: null, descending: term.descending };
      }
      if (expr.kind === 'column' && expr.table === null) {
        const aliasIndex = statement.columns.findIndex(
          (c) => c.kind === 'expr' && c.alias !== null && c.alias.toLowerCase() === expr.name.toLowerCase(),
        );
        if (aliasIndex !== -1) {
          return { output: outputIndexOfResultColumn(statement, aliasIndex, table), compiled: null, descending: term.descending };
        }
      }
      return { output: -1, compiled: compileExpression(expr, scope), descending: term.descending };
    });

    const limit = statement.limit ? integerClause(evaluateConstant(statement.limit, 'LIMIT'), 'LIMIT') : -1n;
    const offset = statement.offset ? integerClause(evaluateConstant(statement.offset, 'OFFSET'), 'OFFSET') : 0n;

    const source: Iterable<RowView | null> = table ? table.scan() : [null];
    let produced: { values: SqlValue[]; keys: SqlValue[] }[] = [];
    const seen = new Set<string>();
    for (const row of source) {
      if (where && truthy(where.evaluate(row)) !== true) continue;
      const values = outputs.map((o) => o.compiled.evaluate(row));
      if (statement.distinct) {
        const key = rowKey(values);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const keys = ordering.map((o) => (o.compiled ? o.compiled.evaluate(row) : values[o.output]!));
      produced.push({ values, keys });
    }

    if (ordering.length > 0) {
      produced.sort((a, b) => {
        for (let i = 0; i < ordering.length; i++) {
          const c = compareValues(a.keys[i]!, b.keys[i]!);
          if (c !== 0) return ordering[i]!.descending ? -c : c;
        }
        return 0;
      });
    }

    const start = offset > 0n ? Number(offset) : 0;
    produced = limit < 0n ? produced.slice(start) : produced.slice(start, start + Number(limit));

    return {
      kind: 'select',
      columns: outputs.map((o) => o.name),
      rows: produced.map((p) => p.values),
      changes: 0,
    };
  }

  // ---- persistence ---------------------------------------------------------

  private persist(): void {
    if (this.path === MEMORY) return;
    const snapshot: Snapshot = {
      format: FORMAT_NAME,
      version: FORMAT_VERSION,
      tables: [...this.tables.values()].map((table) => ({
        sql: table.sql,
        rows: [...table.scan()].map(({ rowid, values }) => [rowid.toString(), ...values.map(encodeValue)]),
      })),
    };
    writeSnapshotAtomically(this.path, snapshot);
  }

  private load(snapshot: Snapshot): void {
    for (const stored of snapshot.tables) {
      const statements = parse(stored.sql);
      const create = statements[0];
      if (statements.length !== 1 || create?.kind !== 'create_table') {
        throw new SqlError('database file is corrupt: bad table definition');
      }
      const table = new Table(create);
      if (!Array.isArray(stored.rows)) throw new SqlError('database file is corrupt: bad rows');
      for (const row of stored.rows) {
        if (!Array.isArray(row) || row.length !== table.columns.length + 1 || typeof row[0] !== 'string') {
          throw new SqlError(`database file is corrupt: bad row in table ${table.name}`);
        }
        const [rowid, ...values] = row;
        if (!/^-?\d+$/.test(rowid)) throw new SqlError(`database file is corrupt: bad rowid in table ${table.name}`);
        table.insert(BigInt(rowid), values.map(decodeValue), null);
      }
      this.tables.set(table.name.toLowerCase(), table);
    }
  }
}

/** Maps the index of a SELECT-list entry to its position after * is expanded. */
function outputIndexOfResultColumn(statement: SelectStatement, resultIndex: number, table: Table | null): number {
  let index = 0;
  for (let i = 0; i < resultIndex; i++) {
    const column = statement.columns[i]!;
    index += column.kind === 'expr' ? 1 : (table?.columns.length ?? 0);
  }
  return index;
}

function integerClause(value: SqlValue, clause: string): bigint {
  if (value === null) throw new SqlError(`datatype mismatch in ${clause}`);
  const n = typeof value === 'string' ? applyAffinity(value, 'INTEGER') : value;
  if (typeof n === 'bigint') return n;
  if (typeof n === 'number' && Number.isInteger(n)) return BigInt(n);
  throw new SqlError(`datatype mismatch in ${clause}`);
}

function ordinal(n: number): string {
  const suffix = n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th';
  return `${n}${suffix}`;
}
