// Random SQL scenarios for differential testing against SQLite.
// Every scenario uses only features QuarryDB supports today.
import { prng } from '../../scripts/seed.js';

export const COLUMNS = ['a', 'b', 'c', 'd', 'e'] as const;
const TABLE_SQL = 'CREATE TABLE t (a INTEGER, b REAL, c TEXT, d NUMERIC, e)';
const TEXTS = ["'a'", "'B'", "'abc'", "'Abc'", "'10'", "'5'", "'2.5'", "' 7'", "'x%y'", "''", "'1e2'", "'-3'"];

export class SqlGenerator {
  private readonly random: () => number;

  constructor(seed: number) {
    this.random = prng(seed);
  }

  int(lo: number, hi: number): number {
    return lo + Math.floor(this.random() * (hi - lo + 1));
  }

  chance(p: number): boolean {
    return this.random() < p;
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length)]!;
  }

  literal(): string {
    switch (this.int(0, 4)) {
      case 0:
        return String(this.int(-5, 20));
      case 1:
        return `${this.int(-20, 40) / 4}`.includes('.') ? `${this.int(-20, 40) / 4}` : `${this.int(-5, 9)}.5`;
      case 2:
        return this.pick(TEXTS);
      case 3:
        return 'NULL';
      default:
        return String(this.int(0, 3));
    }
  }

  value(): string {
    // Values to insert: mostly well-typed, sometimes the "wrong" type on purpose.
    return this.chance(0.15) ? 'NULL' : this.literal();
  }

  leaf(): string {
    return this.chance(0.6) ? this.pick(COLUMNS) : this.literal();
  }

  expr(depth: number): string {
    if (depth <= 0 || this.chance(0.3)) return this.leaf();
    const e = (): string => this.expr(depth - 1);
    switch (this.int(0, 16)) {
      case 0:
        return `(${e()} ${this.pick(['+', '-', '*'])} ${e()})`;
      case 1:
        // Dividing by powers of two keeps REAL results short. SQLite renders
        // long REALs with x87 long-double arithmetic, whose last digit
        // QuarryDB does not reproduce yet (see README, "Differences from SQLite").
        return this.chance(0.5)
          ? `(${e()} / ${this.pick(['2', '4', '-2', '0.5', '0.25', '0', "'2'"])})`
          : `(${e()} % ${e()})`;
      case 2:
        return `(${e()} || ${e()})`;
      case 3:
      case 4:
        return `(${e()} ${this.pick(['=', '<', '<=', '>', '>=', '!=', '<>', '==', 'IS', 'IS NOT'])} ${e()})`;
      case 5:
        return `(${e()} ${this.pick(['AND', 'OR'])} ${e()})`;
      case 6:
        return `(NOT ${e()})`;
      case 7:
        return `(${e()} ${this.chance(0.3) ? 'NOT ' : ''}BETWEEN ${e()} AND ${e()})`;
      case 8: {
        const items = Array.from({ length: this.int(1, 4) }, () => this.leaf());
        return `(${e()} ${this.chance(0.3) ? 'NOT ' : ''}IN (${items.join(', ')}))`;
      }
      case 9: {
        const pattern = this.pick(["'a%'", "'%b%'", "'_'", "'%'", "'1%'", "'A_c'", "'%5'", "'x\\%y'"]);
        const escape = pattern.includes('\\') ? " ESCAPE '\\'" : '';
        return `(${e()} ${this.chance(0.3) ? 'NOT ' : ''}LIKE ${pattern}${escape})`;
      }
      case 10:
        return this.chance(0.5)
          ? `CASE WHEN ${e()} THEN ${e()} ${this.chance(0.5) ? `ELSE ${e()} ` : ''}END`
          : `CASE ${e()} WHEN ${e()} THEN ${e()} WHEN ${e()} THEN ${e()} ELSE ${e()} END`;
      case 11:
        return `CAST(${e()} AS ${this.pick(['INTEGER', 'REAL', 'TEXT', 'NUMERIC'])})`;
      case 12:
        return `${this.pick(['abs', 'length', 'lower', 'upper', 'typeof', 'trim', 'ltrim', 'rtrim'])}(${e()})`;
      case 13:
        return `${this.pick(['coalesce', 'ifnull', 'nullif', 'instr', 'max', 'min'])}(${e()}, ${e()})`;
      case 14:
        return this.chance(0.5) ? `substr(${e()}, ${e()})` : `substr(${e()}, ${e()}, ${e()})`;
      case 15:
        return this.chance(0.5) ? `replace(${e()}, ${e()}, ${e()})` : `iif(${e()}, ${e()}, ${e()})`;
      default:
        return `round(${e()})`;
    }
  }

  insert(): string {
    const rows = Array.from({ length: this.int(1, 4) }, () => `(${COLUMNS.map(() => this.value()).join(', ')})`);
    return `INSERT INTO t (a, b, c, d, e) VALUES ${rows.join(', ')}`;
  }

  select(): string {
    const count = this.int(1, 3);
    const outputs = Array.from({ length: count }, () => this.expr(3));
    const distinct = this.chance(0.15);
    const where = this.chance(0.8) ? ` WHERE ${this.expr(3)}` : '';
    // Order by every output column, then rowid, so the row order is fully determined.
    const order = distinct
      ? outputs.map((_, i) => `${i + 1}${this.chance(0.3) ? ' DESC' : ''}`).join(', ')
      : `${outputs.map((_, i) => `${i + 1}${this.chance(0.3) ? ' DESC' : ''}`).join(', ')}, rowid`;
    const limit = this.chance(0.2) ? ` LIMIT ${this.int(0, 5)}${this.chance(0.5) ? ` OFFSET ${this.int(0, 3)}` : ''}` : '';
    return `SELECT ${distinct ? 'DISTINCT ' : ''}${outputs.join(', ')} FROM t${where} ORDER BY ${order}${limit}`;
  }

  update(): string {
    const column = this.pick(COLUMNS);
    return `UPDATE t SET ${column} = ${this.expr(2)}${this.chance(0.8) ? ` WHERE ${this.expr(2)}` : ''}`;
  }

  delete(): string {
    return `DELETE FROM t WHERE ${this.expr(2)}`;
  }

  /** One scenario: a table, some rows, then a mix of reads and writes. */
  scenario(): string[] {
    const statements = [TABLE_SQL];
    for (let i = 0; i < this.int(3, 6); i++) statements.push(this.insert());
    for (let i = 0; i < 12; i++) {
      const roll = this.random();
      if (roll < 0.7) statements.push(this.select());
      else if (roll < 0.85) statements.push(this.update());
      else if (roll < 0.93) statements.push(this.delete());
      else statements.push(this.insert());
    }
    statements.push('SELECT rowid, a, b, c, d, e, typeof(a), typeof(b), typeof(c), typeof(d), typeof(e) FROM t ORDER BY rowid');
    return statements;
  }
}
