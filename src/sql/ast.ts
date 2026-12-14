import type { SqlValue } from '../engine/values.js';

export type BinaryOperator =
  | '||'
  | '*'
  | '/'
  | '%'
  | '+'
  | '-'
  | '<'
  | '<='
  | '>'
  | '>='
  | '='
  | '!='
  | 'IS'
  | 'IS NOT'
  | 'AND'
  | 'OR';

/** Every expression node remembers where it came from, for errors and column names. */
interface Located {
  start: number;
  end: number;
}

export type Expr = Located &
  (
    | { kind: 'literal'; value: SqlValue }
    | { kind: 'column'; table: string | null; name: string }
    | { kind: 'unary'; op: '-' | '+' | 'NOT'; operand: Expr }
    | { kind: 'binary'; op: BinaryOperator; left: Expr; right: Expr }
    | { kind: 'between'; operand: Expr; low: Expr; high: Expr; negated: boolean }
    | { kind: 'in'; operand: Expr; list: Expr[]; negated: boolean }
    | { kind: 'like'; operand: Expr; pattern: Expr; escape: Expr | null; negated: boolean }
    | { kind: 'case'; base: Expr | null; whens: { when: Expr; then: Expr }[]; otherwise: Expr | null }
    | { kind: 'cast'; operand: Expr; typeName: string }
    | { kind: 'call'; name: string; args: Expr[]; star: boolean; distinct: boolean }
  );

export interface ColumnDef {
  name: string;
  typeName: string;
  notNull: boolean;
  primaryKey: boolean;
  unique: boolean;
  defaultValue: Expr | null;
}

export interface TableConstraint {
  kind: 'primary_key' | 'unique';
  columns: string[];
}

export interface CreateTableStatement {
  kind: 'create_table';
  name: string;
  ifNotExists: boolean;
  columns: ColumnDef[];
  constraints: TableConstraint[];
  text: string;
}

export interface DropTableStatement {
  kind: 'drop_table';
  name: string;
  ifExists: boolean;
  text: string;
}

export interface InsertStatement {
  kind: 'insert';
  table: string;
  columns: string[] | null;
  rows: Expr[][];
  text: string;
}

export type ResultColumn =
  | { kind: 'star' }
  | { kind: 'table_star'; table: string }
  | { kind: 'expr'; expr: Expr; alias: string | null; text: string };

export interface OrderingTerm {
  expr: Expr;
  descending: boolean;
}

export interface SelectStatement {
  kind: 'select';
  distinct: boolean;
  columns: ResultColumn[];
  from: { table: string; alias: string | null } | null;
  where: Expr | null;
  orderBy: OrderingTerm[];
  limit: Expr | null;
  offset: Expr | null;
  text: string;
}

export interface UpdateStatement {
  kind: 'update';
  table: string;
  assignments: { column: string; value: Expr }[];
  where: Expr | null;
  text: string;
}

export interface DeleteStatement {
  kind: 'delete';
  table: string;
  where: Expr | null;
  text: string;
}

export type Statement =
  | CreateTableStatement
  | DropTableStatement
  | InsertStatement
  | SelectStatement
  | UpdateStatement
  | DeleteStatement;
