import { SqlError } from '../errors.js';
import type { CreateTableStatement, Expr } from '../sql/ast.js';
import { affinityOf, rowKey, type Affinity, type SqlValue } from './values.js';

export interface Column {
  name: string;
  typeName: string;
  affinity: Affinity;
  notNull: boolean;
  primaryKey: boolean;
  defaultValue: Expr | null;
}

/** A UNIQUE or PRIMARY KEY constraint, enforced with an in-memory hash map. */
interface UniqueConstraint {
  columns: number[];
  description: string;
  entries: Map<string, bigint>;
}

/**
 * Records how to reverse each change, so a statement that fails halfway
 * leaves the table exactly as it was.
 */
export type UndoLog = (() => void)[];

/**
 * A table held in memory: rows keyed by rowid, scanned in rowid order.
 *
 * This is the baseline storage. The roadmap replaces it with a paged
 * B-tree on disk; everything above this class only uses its public API.
 */
export class Table {
  readonly name: string;
  readonly sql: string;
  readonly columns: Column[];
  /** Index of the INTEGER PRIMARY KEY column (an alias for the rowid), or -1. */
  readonly rowidColumn: number;
  private readonly uniques: UniqueConstraint[] = [];
  private readonly rows = new Map<bigint, SqlValue[]>();
  private sortedRowids: bigint[] | null = [];
  private maxRowid: bigint | null = null;

  constructor(statement: CreateTableStatement) {
    this.name = statement.name;
    this.sql = statement.text;

    const seen = new Set<string>();
    this.columns = statement.columns.map((def) => {
      const lower = def.name.toLowerCase();
      if (seen.has(lower)) throw new SqlError(`duplicate column name: ${def.name}`);
      seen.add(lower);
      return {
        name: def.name,
        typeName: def.typeName,
        affinity: affinityOf(def.typeName),
        notNull: def.notNull,
        primaryKey: def.primaryKey,
        defaultValue: def.defaultValue,
      };
    });

    const indexOf = (name: string): number => {
      const i = this.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
      if (i === -1) throw new SqlError(`no such column: ${name}`);
      return i;
    };

    // Collect the primary key, which may come from a column or a table constraint.
    const primaryKeys: number[][] = [];
    const setPrimaryKey = (cols: number[]): void => {
      if (primaryKeys.length > 0) throw new SqlError(`table "${this.name}" has more than one primary key`);
      primaryKeys.push(cols);
    };
    this.columns.forEach((c, i) => {
      if (c.primaryKey) setPrimaryKey([i]);
    });
    const uniqueSets: number[][] = [];
    this.columns.forEach((_, i) => {
      if (statement.columns[i]!.unique) uniqueSets.push([i]);
    });
    for (const constraint of statement.constraints) {
      const cols = constraint.columns.map(indexOf);
      if (constraint.kind === 'primary_key') {
        setPrimaryKey(cols);
        for (const i of cols) this.columns[i]!.primaryKey = true;
      } else {
        uniqueSets.push(cols);
      }
    }

    // A single-column primary key declared exactly as INTEGER becomes the rowid.
    const pk: number[] | null = primaryKeys[0] ?? null;
    let rowidColumn = -1;
    if (pk !== null && pk.length === 1 && this.columns[pk[0]!]!.typeName.toUpperCase() === 'INTEGER') {
      rowidColumn = pk[0]!;
    } else if (pk !== null) {
      uniqueSets.unshift(pk);
    }
    this.rowidColumn = rowidColumn;

    if (this.columns.length === 0) throw new SqlError('a table needs at least one column');

    for (const cols of uniqueSets) {
      this.uniques.push({
        columns: cols,
        description: cols.map((i) => `${this.name}.${this.columns[i]!.name}`).join(', '),
        entries: new Map(),
      });
    }
  }

  get rowCount(): number {
    return this.rows.size;
  }

  columnIndex(name: string): number {
    return this.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
  }

  /** Rows in rowid order. Safe to call while the caller collects rows to change later. */
  *scan(): Generator<{ rowid: bigint; values: SqlValue[] }> {
    for (const rowid of this.orderedRowids()) {
      const values = this.rows.get(rowid);
      if (values) yield { rowid, values };
    }
  }

  get(rowid: bigint): SqlValue[] | undefined {
    return this.rows.get(rowid);
  }

  /** The rowid SQLite would pick for a new row: one more than the largest in use. */
  nextRowid(): bigint {
    const max = this.largestRowid();
    if (max >= 2n ** 63n - 1n) throw new SqlError('database or disk is full (no rowid left)');
    return max + 1n;
  }

  insert(rowid: bigint, values: SqlValue[], undo: UndoLog | null): void {
    if (this.rows.has(rowid)) {
      const what = this.rowidColumn === -1 ? `${this.name}.rowid` : `${this.name}.${this.columns[this.rowidColumn]!.name}`;
      throw new SqlError(`UNIQUE constraint failed: ${what}`);
    }
    this.checkNotNull(values);
    const keys = this.uniqueKeys(values);
    keys.forEach((key, i) => {
      if (key !== null && this.uniques[i]!.entries.has(key)) {
        throw new SqlError(`UNIQUE constraint failed: ${this.uniques[i]!.description}`);
      }
    });
    keys.forEach((key, i) => {
      if (key !== null) this.uniques[i]!.entries.set(key, rowid);
    });
    this.rows.set(rowid, values);

    if (this.sortedRowids !== null) {
      const last = this.sortedRowids[this.sortedRowids.length - 1];
      if (last === undefined || rowid > last) this.sortedRowids.push(rowid);
      else this.sortedRowids = null;
    }
    if (this.rows.size === 1) this.maxRowid = rowid;
    else if (this.maxRowid !== null && rowid > this.maxRowid) this.maxRowid = rowid;

    undo?.push(() => this.remove(rowid, null));
  }

  remove(rowid: bigint, undo: UndoLog | null): void {
    const values = this.rows.get(rowid);
    if (!values) return;
    this.uniqueKeys(values).forEach((key, i) => {
      if (key !== null) this.uniques[i]!.entries.delete(key);
    });
    this.rows.delete(rowid);
    this.sortedRowids = null;
    if (rowid === this.maxRowid) this.maxRowid = null;
    undo?.push(() => this.insert(rowid, values, null));
  }

  /** Replaces a row, possibly moving it to a new rowid. Fails without side effects. */
  update(oldRowid: bigint, newRowid: bigint, values: SqlValue[], undo: UndoLog | null): void {
    const old = this.rows.get(oldRowid);
    if (!old) throw new Error(`internal error: row ${oldRowid} vanished`);
    this.remove(oldRowid, null);
    try {
      this.insert(newRowid, values, null);
    } catch (error) {
      this.insert(oldRowid, old, null);
      throw error;
    }
    undo?.push(() => {
      this.remove(newRowid, null);
      this.insert(oldRowid, old, null);
    });
  }

  private checkNotNull(values: SqlValue[]): void {
    this.columns.forEach((c, i) => {
      if (c.notNull && values[i] === null && i !== this.rowidColumn) {
        throw new SqlError(`NOT NULL constraint failed: ${this.name}.${c.name}`);
      }
    });
  }

  /** The key of each unique constraint for a row; null when the row has a NULL there. */
  private uniqueKeys(values: SqlValue[]): (string | null)[] {
    return this.uniques.map((u) => {
      const parts = u.columns.map((i) => values[i]!);
      return parts.some((v) => v === null) ? null : rowKey(parts);
    });
  }

  private orderedRowids(): bigint[] {
    if (this.sortedRowids === null) {
      this.sortedRowids = [...this.rows.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    return this.sortedRowids;
  }

  private largestRowid(): bigint {
    if (this.maxRowid === null) {
      if (this.rows.size === 0) return 0n;
      let max: bigint | null = null;
      for (const rowid of this.rows.keys()) if (max === null || rowid > max) max = rowid;
      this.maxRowid = max;
    }
    return this.maxRowid!;
  }
}
