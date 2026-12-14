import { SqlError, positionAt } from '../errors.js';
import { INT64_MAX } from '../engine/values.js';
import type {
  BinaryOperator,
  ColumnDef,
  CreateTableStatement,
  DeleteStatement,
  DropTableStatement,
  Expr,
  InsertStatement,
  OrderingTerm,
  ResultColumn,
  SelectStatement,
  Statement,
  TableConstraint,
  UpdateStatement,
} from './ast.js';
import { tokenize, type Token } from './lexer.js';

/** Keywords that may still be used as table or column names. */
const NAME_KEYWORDS: ReadonlySet<string> = new Set(['KEY']);

/**
 * Features the grammar recognizes but the engine does not implement yet.
 * They fail with a clear message instead of a confusing syntax error.
 */
const NOT_YET: Readonly<Record<string, string>> = {
  JOIN: 'JOIN is not supported yet',
  GROUP: 'GROUP BY is not supported yet',
  HAVING: 'HAVING is not supported yet',
  UNION: 'compound SELECT (UNION) is not supported yet',
  EXISTS: 'EXISTS subqueries are not supported yet',
  CHECK: 'CHECK constraints are not supported yet',
  GLOB: 'GLOB is not supported yet',
};

type ExprBody = Expr extends infer E ? (E extends Expr ? Omit<E, 'start' | 'end'> : never) : never;

class Parser {
  private pos = 0;
  private readonly tokens: Token[];

  constructor(private readonly source: string) {
    this.tokens = tokenize(source);
  }

  // ---- token helpers -------------------------------------------------------

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private next(): Token {
    const token = this.peek();
    if (token.type !== 'eof') this.pos++;
    return token;
  }

  private previousEnd(): number {
    return this.tokens[Math.max(this.pos - 1, 0)]!.end;
  }

  private error(message: string, token: Token = this.peek()): SqlError {
    return new SqlError(message, positionAt(this.source, token.start));
  }

  private describe(token: Token): string {
    if (token.type === 'eof') return 'end of input';
    return `"${this.source.slice(token.start, token.end)}"`;
  }

  private unexpected(token: Token = this.peek()): SqlError {
    if (token.type === 'keyword' && NOT_YET[token.value]) return this.error(NOT_YET[token.value]!, token);
    return this.error(`syntax error near ${this.describe(token)}`, token);
  }

  private isKeyword(word: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.type === 'keyword' && token.value === word;
  }

  private acceptKeyword(word: string): boolean {
    if (this.isKeyword(word)) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectKeyword(word: string): void {
    if (!this.acceptKeyword(word)) {
      const token = this.peek();
      if (token.type === 'keyword' && NOT_YET[token.value]) throw this.unexpected(token);
      throw this.error(`expected ${word} but found ${this.describe(token)}`);
    }
  }

  private isOperator(op: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token.type === 'operator' && token.value === op;
  }

  private acceptOperator(op: string): boolean {
    if (this.isOperator(op)) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectOperator(op: string): void {
    if (!this.acceptOperator(op)) {
      throw this.error(`expected "${op}" but found ${this.describe(this.peek())}`);
    }
  }

  private isName(offset = 0): boolean {
    const token = this.peek(offset);
    return token.type === 'identifier' || (token.type === 'keyword' && NAME_KEYWORDS.has(token.value));
  }

  private name(what: string): string {
    const token = this.peek();
    if (this.isName()) {
      this.pos++;
      return token.value;
    }
    if (token.type === 'keyword' && NOT_YET[token.value]) throw this.unexpected(token);
    throw this.error(`expected ${what} but found ${this.describe(token)}`);
  }

  private node(start: number, body: ExprBody): Expr {
    return { ...body, start, end: this.previousEnd() } as Expr;
  }

  // ---- statements ----------------------------------------------------------

  parseScript(): Statement[] {
    const statements: Statement[] = [];
    for (;;) {
      while (this.acceptOperator(';')) {
        // empty statement
      }
      if (this.peek().type === 'eof') break;
      statements.push(this.statement());
      if (this.peek().type !== 'eof' && !this.isOperator(';')) throw this.unexpected();
    }
    return statements;
  }

  private statement(): Statement {
    const token = this.peek();
    if (token.type === 'keyword') {
      switch (token.value) {
        case 'CREATE':
          return this.createTable();
        case 'DROP':
          return this.dropTable();
        case 'INSERT':
          return this.insert();
        case 'SELECT':
          return this.select();
        case 'UPDATE':
          return this.update();
        case 'DELETE':
          return this.delete();
      }
    }
    if (token.type === 'identifier') {
      const word = token.value.toUpperCase();
      if (word === 'BEGIN' || word === 'COMMIT' || word === 'ROLLBACK') {
        throw this.error('transactions (BEGIN/COMMIT/ROLLBACK) are not supported yet', token);
      }
      if (word === 'ALTER') throw this.error('ALTER TABLE is not supported yet', token);
      if (word === 'EXPLAIN') throw this.error('EXPLAIN is not supported yet', token);
      if (word === 'WITH') throw this.error('common table expressions (WITH) are not supported yet', token);
    }
    throw this.unexpected(token);
  }

  private textFrom(start: number): string {
    return this.source.slice(start, this.previousEnd());
  }

  private createTable(): CreateTableStatement {
    const start = this.next().start; // CREATE
    if (this.isName() && this.peek().value.toUpperCase() === 'INDEX') {
      throw this.error('CREATE INDEX is not supported yet');
    }
    if (this.isKeyword('UNIQUE')) throw this.error('CREATE INDEX is not supported yet');
    this.expectKeyword('TABLE');
    let ifNotExists = false;
    if (this.acceptKeyword('IF')) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const name = this.name('a table name');
    if (this.isKeyword('AS')) throw this.error('CREATE TABLE ... AS SELECT is not supported yet');
    this.expectOperator('(');
    const columns: ColumnDef[] = [];
    const constraints: TableConstraint[] = [];
    do {
      const foreignKey = this.isName() && this.peek().value.toUpperCase() === 'FOREIGN' && this.isKeyword('KEY', 1);
      if (this.isKeyword('PRIMARY') || this.isKeyword('UNIQUE') || this.isKeyword('CONSTRAINT') ||
        this.isKeyword('CHECK') || foreignKey) {
        constraints.push(this.tableConstraint());
      } else {
        if (constraints.length > 0) throw this.error('column definitions must come before table constraints');
        columns.push(this.columnDef());
      }
    } while (this.acceptOperator(','));
    this.expectOperator(')');
    if (this.isName() && this.peek().value.toUpperCase() === 'WITHOUT') {
      throw this.error('WITHOUT ROWID tables are not supported yet');
    }
    if (this.isName() && this.peek().value.toUpperCase() === 'STRICT') {
      throw this.error('STRICT tables are not supported yet');
    }
    return { kind: 'create_table', name, ifNotExists, columns, constraints, text: this.textFrom(start) };
  }

  private columnDef(): ColumnDef {
    const name = this.name('a column name');
    const typeParts: string[] = [];
    while (this.peek().type === 'identifier' && !this.peek().quoted) {
      const word = this.peek().value.toUpperCase();
      if (word === 'AUTOINCREMENT' || word === 'COLLATE' || word === 'REFERENCES' || word === 'GENERATED') break;
      typeParts.push(this.next().value);
    }
    let typeName = typeParts.join(' ');
    if (typeParts.length > 0 && this.acceptOperator('(')) {
      const sizeStart = this.peek().start;
      this.signedNumberText();
      if (this.acceptOperator(',')) this.signedNumberText();
      const sizeText = this.source.slice(sizeStart, this.previousEnd());
      this.expectOperator(')');
      typeName += `(${sizeText.replace(/\s+/g, '')})`;
    }

    const column: ColumnDef = {
      name,
      typeName,
      notNull: false,
      primaryKey: false,
      unique: false,
      defaultValue: null,
    };

    for (;;) {
      if (this.acceptKeyword('CONSTRAINT')) this.name('a constraint name');
      if (this.acceptKeyword('PRIMARY')) {
        this.expectKeyword('KEY');
        if (!this.acceptKeyword('ASC')) this.acceptKeyword('DESC');
        column.primaryKey = true;
      } else if (this.acceptKeyword('NOT')) {
        this.expectKeyword('NULL');
        column.notNull = true;
      } else if (this.acceptKeyword('NULL')) {
        // explicitly nullable: nothing to record
      } else if (this.acceptKeyword('UNIQUE')) {
        column.unique = true;
      } else if (this.acceptKeyword('DEFAULT')) {
        column.defaultValue = this.defaultValue();
      } else if (this.isKeyword('CHECK')) {
        throw this.unexpected();
      } else if (this.isName() && !this.peek().quoted) {
        const word = this.peek().value.toUpperCase();
        if (word === 'AUTOINCREMENT') throw this.error('AUTOINCREMENT is not supported yet');
        if (word === 'COLLATE') throw this.error('COLLATE is not supported yet');
        if (word === 'REFERENCES') throw this.error('foreign keys are not supported yet');
        if (word === 'GENERATED') throw this.error('generated columns are not supported yet');
        break;
      } else {
        break;
      }
    }
    return column;
  }

  private signedNumberText(): void {
    if (!this.acceptOperator('-')) this.acceptOperator('+');
    const token = this.next();
    if (token.type !== 'integer' && token.type !== 'real') throw this.unexpected(token);
  }

  private defaultValue(): Expr {
    if (this.acceptOperator('(')) {
      const expr = this.expression();
      this.expectOperator(')');
      return expr;
    }
    const start = this.peek().start;
    if (this.isOperator('-') || this.isOperator('+')) {
      const op = this.next().value as '-' | '+';
      const operand = this.primary();
      if (operand.kind !== 'literal') throw this.error('DEFAULT must be a literal or a parenthesized expression');
      return this.node(start, { kind: 'unary', op, operand });
    }
    const value = this.primary();
    if (value.kind !== 'literal') {
      throw this.error('DEFAULT must be a literal or a parenthesized expression');
    }
    return value;
  }

  private tableConstraint(): TableConstraint {
    if (this.acceptKeyword('CONSTRAINT')) this.name('a constraint name');
    if (this.isKeyword('CHECK')) throw this.unexpected();
    if (this.isName() && this.peek().value.toUpperCase() === 'FOREIGN') {
      throw this.error('foreign keys are not supported yet');
    }
    let kind: TableConstraint['kind'];
    if (this.acceptKeyword('PRIMARY')) {
      this.expectKeyword('KEY');
      kind = 'primary_key';
    } else {
      this.expectKeyword('UNIQUE');
      kind = 'unique';
    }
    this.expectOperator('(');
    const columns: string[] = [];
    do {
      columns.push(this.name('a column name'));
      if (!this.acceptKeyword('ASC')) this.acceptKeyword('DESC');
    } while (this.acceptOperator(','));
    this.expectOperator(')');
    return { kind, columns };
  }

  private dropTable(): DropTableStatement {
    const start = this.next().start; // DROP
    if (this.isName() && this.peek().value.toUpperCase() === 'INDEX') {
      throw this.error('DROP INDEX is not supported yet');
    }
    this.expectKeyword('TABLE');
    let ifExists = false;
    if (this.acceptKeyword('IF')) {
      this.expectKeyword('EXISTS');
      ifExists = true;
    }
    const name = this.name('a table name');
    return { kind: 'drop_table', name, ifExists, text: this.textFrom(start) };
  }

  private insert(): InsertStatement {
    const start = this.next().start; // INSERT
    if (this.acceptKeyword('OR')) throw this.error('INSERT OR ... conflict clauses are not supported yet');
    this.expectKeyword('INTO');
    const table = this.name('a table name');
    let columns: string[] | null = null;
    if (this.acceptOperator('(')) {
      columns = [];
      do {
        columns.push(this.name('a column name'));
      } while (this.acceptOperator(','));
      this.expectOperator(')');
    }
    if (this.isKeyword('SELECT')) throw this.error('INSERT ... SELECT is not supported yet');
    if (this.isKeyword('DEFAULT')) {
      this.next();
      this.expectKeyword('VALUES');
      return { kind: 'insert', table, columns: columns ?? [], rows: [[]], text: this.textFrom(start) };
    }
    this.expectKeyword('VALUES');
    const rows: Expr[][] = [];
    do {
      this.expectOperator('(');
      const row: Expr[] = [];
      do {
        row.push(this.expression());
      } while (this.acceptOperator(','));
      this.expectOperator(')');
      if (rows.length > 0 && row.length !== rows[0]!.length) {
        throw this.error('all VALUES must have the same number of terms');
      }
      rows.push(row);
    } while (this.acceptOperator(','));
    if (this.isName() && this.peek().value.toUpperCase() === 'RETURNING') {
      throw this.error('RETURNING is not supported yet');
    }
    return { kind: 'insert', table, columns, rows, text: this.textFrom(start) };
  }

  private select(): SelectStatement {
    const start = this.next().start; // SELECT
    let distinct = false;
    if (this.acceptKeyword('DISTINCT')) distinct = true;
    else this.acceptKeyword('ALL');

    const columns: ResultColumn[] = [];
    do {
      columns.push(this.resultColumn());
    } while (this.acceptOperator(','));

    let from: SelectStatement['from'] = null;
    if (this.acceptKeyword('FROM')) {
      if (this.isOperator('(')) throw this.error('subqueries in FROM are not supported yet');
      const table = this.name('a table name');
      let alias: string | null = null;
      if (this.acceptKeyword('AS')) alias = this.name('an alias');
      else if (this.isName()) alias = this.name('an alias');
      from = { table, alias };
      if (this.isOperator(',')) throw this.error('joins (FROM a, b) are not supported yet');
      if (this.isName() && ['LEFT', 'INNER', 'CROSS', 'NATURAL', 'RIGHT', 'FULL'].includes(this.peek().value.toUpperCase())) {
        throw this.error('JOIN is not supported yet');
      }
    }

    const where = this.acceptKeyword('WHERE') ? this.expression() : null;

    if (this.isKeyword('GROUP') || this.isKeyword('HAVING') || this.isKeyword('UNION') || this.isKeyword('JOIN')) {
      throw this.unexpected();
    }
    if (this.isName() && ['EXCEPT', 'INTERSECT', 'WINDOW'].includes(this.peek().value.toUpperCase())) {
      throw this.error(`${this.peek().value.toUpperCase()} is not supported yet`);
    }

    const orderBy: OrderingTerm[] = [];
    if (this.acceptKeyword('ORDER')) {
      this.expectKeyword('BY');
      do {
        const expr = this.expression();
        let descending = false;
        if (this.acceptKeyword('DESC')) descending = true;
        else this.acceptKeyword('ASC');
        if (this.isName() && this.peek().value.toUpperCase() === 'NULLS') {
          throw this.error('NULLS FIRST/LAST is not supported yet');
        }
        orderBy.push({ expr, descending });
      } while (this.acceptOperator(','));
    }

    let limit: Expr | null = null;
    let offset: Expr | null = null;
    if (this.acceptKeyword('LIMIT')) {
      limit = this.expression();
      if (this.acceptKeyword('OFFSET')) {
        offset = this.expression();
      } else if (this.acceptOperator(',')) {
        // LIMIT <offset>, <count>
        offset = limit;
        limit = this.expression();
      }
    }

    return { kind: 'select', distinct, columns, from, where, orderBy, limit, offset, text: this.textFrom(start) };
  }

  private resultColumn(): ResultColumn {
    if (this.acceptOperator('*')) return { kind: 'star' };
    if (this.isName() && this.isOperator('.', 1) && this.isOperator('*', 2)) {
      const table = this.name('a table name');
      this.next();
      this.next();
      return { kind: 'table_star', table };
    }
    const expr = this.expression();
    const text = this.source.slice(expr.start, expr.end);
    let alias: string | null = null;
    if (this.acceptKeyword('AS')) {
      alias = this.peek().type === 'string' ? this.next().value : this.name('an alias');
    } else if (this.isName()) {
      alias = this.name('an alias');
    }
    return { kind: 'expr', expr, alias, text };
  }

  private update(): UpdateStatement {
    const start = this.next().start; // UPDATE
    if (this.acceptKeyword('OR')) throw this.error('UPDATE OR ... conflict clauses are not supported yet');
    const table = this.name('a table name');
    this.expectKeyword('SET');
    const assignments: UpdateStatement['assignments'] = [];
    do {
      if (this.isOperator('(')) throw this.error('row-value assignments are not supported yet');
      const column = this.name('a column name');
      this.expectOperator('=');
      assignments.push({ column, value: this.expression() });
    } while (this.acceptOperator(','));
    if (this.isKeyword('FROM')) throw this.error('UPDATE ... FROM is not supported yet');
    const where = this.acceptKeyword('WHERE') ? this.expression() : null;
    return { kind: 'update', table, assignments, where, text: this.textFrom(start) };
  }

  private delete(): DeleteStatement {
    const start = this.next().start; // DELETE
    this.expectKeyword('FROM');
    const table = this.name('a table name');
    const where = this.acceptKeyword('WHERE') ? this.expression() : null;
    return { kind: 'delete', table, where, text: this.textFrom(start) };
  }

  // ---- expressions (lowest precedence first) -------------------------------

  expression(): Expr {
    return this.or();
  }

  private or(): Expr {
    const start = this.peek().start;
    let left = this.and();
    while (this.acceptKeyword('OR')) {
      const right = this.and();
      left = this.node(start, { kind: 'binary', op: 'OR', left, right });
    }
    return left;
  }

  private and(): Expr {
    const start = this.peek().start;
    let left = this.not();
    while (this.acceptKeyword('AND')) {
      const right = this.not();
      left = this.node(start, { kind: 'binary', op: 'AND', left, right });
    }
    return left;
  }

  private not(): Expr {
    const start = this.peek().start;
    if (this.acceptKeyword('NOT')) {
      const operand = this.not();
      return this.node(start, { kind: 'unary', op: 'NOT', operand });
    }
    return this.equality();
  }

  /** = == != <> IS IN LIKE BETWEEN ISNULL NOTNULL, all at one level as in SQLite. */
  private equality(): Expr {
    const start = this.peek().start;
    let left = this.comparison();
    for (;;) {
      if (this.isOperator('=') || this.isOperator('==') || this.isOperator('!=') || this.isOperator('<>')) {
        const op: BinaryOperator = ['=', '=='].includes(this.next().value) ? '=' : '!=';
        const right = this.comparison();
        left = this.node(start, { kind: 'binary', op, left, right });
        continue;
      }
      if (this.acceptKeyword('IS')) {
        const negated = this.acceptKeyword('NOT');
        if (this.isKeyword('DISTINCT')) throw this.error('IS DISTINCT FROM is not supported yet');
        const right = this.comparison();
        left = this.node(start, { kind: 'binary', op: negated ? 'IS NOT' : 'IS', left, right });
        continue;
      }
      if (this.acceptKeyword('ISNULL')) {
        left = this.node(start, { kind: 'binary', op: 'IS', left, right: this.nullLiteral() });
        continue;
      }
      if (this.acceptKeyword('NOTNULL')) {
        left = this.node(start, { kind: 'binary', op: 'IS NOT', left, right: this.nullLiteral() });
        continue;
      }
      if (this.isKeyword('NOT') && this.isKeyword('NULL', 1)) {
        this.next();
        this.next();
        left = this.node(start, { kind: 'binary', op: 'IS NOT', left, right: this.nullLiteral() });
        continue;
      }
      const negated = this.isKeyword('NOT') &&
        (this.isKeyword('IN', 1) || this.isKeyword('LIKE', 1) || this.isKeyword('BETWEEN', 1) || this.isKeyword('GLOB', 1));
      if (negated) this.next();
      if (this.acceptKeyword('IN')) {
        this.expectOperator('(');
        if (this.isKeyword('SELECT')) throw this.error('IN (SELECT ...) subqueries are not supported yet');
        const list: Expr[] = [];
        if (!this.isOperator(')')) {
          do {
            list.push(this.expression());
          } while (this.acceptOperator(','));
        }
        this.expectOperator(')');
        left = this.node(start, { kind: 'in', operand: left, list, negated });
        continue;
      }
      if (this.acceptKeyword('LIKE')) {
        const pattern = this.comparison();
        const escape = this.acceptKeyword('ESCAPE') ? this.comparison() : null;
        left = this.node(start, { kind: 'like', operand: left, pattern, escape, negated });
        continue;
      }
      if (this.acceptKeyword('BETWEEN')) {
        const low = this.comparison();
        this.expectKeyword('AND');
        const high = this.comparison();
        left = this.node(start, { kind: 'between', operand: left, low, high, negated });
        continue;
      }
      if (this.isKeyword('GLOB')) throw this.unexpected();
      if (negated) throw this.unexpected();
      return left;
    }
  }

  private nullLiteral(): Expr {
    const end = this.previousEnd();
    return { kind: 'literal', value: null, start: end, end };
  }

  private comparison(): Expr {
    const start = this.peek().start;
    let left = this.additive();
    while (this.isOperator('<') || this.isOperator('<=') || this.isOperator('>') || this.isOperator('>=')) {
      const op = this.next().value as BinaryOperator;
      const right = this.additive();
      left = this.node(start, { kind: 'binary', op, left, right });
    }
    if (this.isOperator('&') || this.isOperator('|') || this.isOperator('<<') || this.isOperator('>>')) {
      throw this.error('bitwise operators are not supported yet');
    }
    return left;
  }

  private additive(): Expr {
    const start = this.peek().start;
    let left = this.multiplicative();
    while (this.isOperator('+') || this.isOperator('-')) {
      const op = this.next().value as BinaryOperator;
      const right = this.multiplicative();
      left = this.node(start, { kind: 'binary', op, left, right });
    }
    return left;
  }

  private multiplicative(): Expr {
    const start = this.peek().start;
    let left = this.concat();
    while (this.isOperator('*') || this.isOperator('/') || this.isOperator('%')) {
      const op = this.next().value as BinaryOperator;
      const right = this.concat();
      left = this.node(start, { kind: 'binary', op, left, right });
    }
    return left;
  }

  private concat(): Expr {
    const start = this.peek().start;
    let left = this.unary();
    while (this.acceptOperator('||')) {
      const right = this.unary();
      left = this.node(start, { kind: 'binary', op: '||', left, right });
    }
    return left;
  }

  private unary(): Expr {
    const start = this.peek().start;
    if (this.isOperator('-') || this.isOperator('+')) {
      const op = this.next().value as '-' | '+';
      const operand = this.unary();
      return this.node(start, { kind: 'unary', op, operand });
    }
    if (this.isOperator('~')) throw this.error('bitwise operators are not supported yet');
    const expr = this.primary();
    if (this.isName() && this.peek().value.toUpperCase() === 'COLLATE') {
      throw this.error('COLLATE is not supported yet');
    }
    return expr;
  }

  private primary(): Expr {
    const token = this.peek();
    const start = token.start;

    switch (token.type) {
      case 'string':
        this.next();
        return this.node(start, { kind: 'literal', value: token.value });
      case 'integer':
        this.next();
        return this.node(start, { kind: 'literal', value: this.integerLiteral(token) });
      case 'real':
        this.next();
        return this.node(start, { kind: 'literal', value: Number(token.value) });
      case 'operator':
        if (this.acceptOperator('(')) {
          if (this.isKeyword('SELECT')) throw this.error('scalar subqueries are not supported yet');
          const inner = this.expression();
          if (this.isOperator(',')) throw this.error('row values are not supported yet');
          this.expectOperator(')');
          return { ...inner, start, end: this.previousEnd() };
        }
        if (token.value === '?') throw this.error('bound parameters are not supported yet');
        break;
      case 'keyword':
        if (this.acceptKeyword('NULL')) return this.node(start, { kind: 'literal', value: null });
        if (this.acceptKeyword('TRUE')) return this.node(start, { kind: 'literal', value: 1n });
        if (this.acceptKeyword('FALSE')) return this.node(start, { kind: 'literal', value: 0n });
        if (this.isKeyword('CASE')) return this.caseExpression();
        if (this.isKeyword('CAST')) return this.castExpression();
        if (this.isKeyword('EXISTS') || this.isKeyword('SELECT')) throw this.unexpected();
        if (NAME_KEYWORDS.has(token.value)) break;
        throw this.unexpected();
      case 'identifier':
        break;
      case 'eof':
        throw this.error('incomplete input');
    }

    if (!this.isName()) throw this.unexpected();
    const first = this.name('an expression');

    if (this.isOperator('(') && !token.quoted) {
      return this.functionCall(first, start);
    }
    if (this.acceptOperator('.')) {
      const column = this.name('a column name');
      return this.node(start, { kind: 'column', table: first, name: column });
    }
    return this.node(start, { kind: 'column', table: null, name: first });
  }

  private integerLiteral(token: Token): bigint | number {
    const text = token.value;
    if (/^0[xX]/.test(text)) {
      const n = BigInt(text);
      if (n > 2n ** 64n - 1n) throw this.error(`hex literal too big: ${text}`, token);
      return n > INT64_MAX ? n - 2n ** 64n : n;
    }
    const n = BigInt(text);
    return n > INT64_MAX ? Number(text) : n;
  }

  private functionCall(name: string, start: number): Expr {
    this.expectOperator('(');
    const upper = name.toUpperCase();
    if (this.acceptOperator('*')) {
      this.expectOperator(')');
      return this.node(start, { kind: 'call', name: upper, args: [], star: true, distinct: false });
    }
    const distinct = this.acceptKeyword('DISTINCT');
    const args: Expr[] = [];
    if (!this.isOperator(')')) {
      do {
        args.push(this.expression());
      } while (this.acceptOperator(','));
    }
    this.expectOperator(')');
    if (this.isName() && ['FILTER', 'OVER'].includes(this.peek().value.toUpperCase())) {
      throw this.error('window functions and FILTER clauses are not supported yet');
    }
    return this.node(start, { kind: 'call', name: upper, args, star: false, distinct });
  }

  private caseExpression(): Expr {
    const start = this.next().start; // CASE
    const base = this.isKeyword('WHEN') ? null : this.expression();
    const whens: { when: Expr; then: Expr }[] = [];
    while (this.acceptKeyword('WHEN')) {
      const when = this.expression();
      this.expectKeyword('THEN');
      whens.push({ when, then: this.expression() });
    }
    if (whens.length === 0) throw this.error('CASE needs at least one WHEN');
    const otherwise = this.acceptKeyword('ELSE') ? this.expression() : null;
    this.expectKeyword('END');
    return this.node(start, { kind: 'case', base, whens, otherwise });
  }

  private castExpression(): Expr {
    const start = this.next().start; // CAST
    this.expectOperator('(');
    const operand = this.expression();
    this.expectKeyword('AS');
    const parts: string[] = [];
    while (this.peek().type === 'identifier') parts.push(this.next().value);
    if (parts.length === 0) throw this.error('expected a type name');
    if (this.acceptOperator('(')) {
      this.signedNumberText();
      if (this.acceptOperator(',')) this.signedNumberText();
      this.expectOperator(')');
    }
    this.expectOperator(')');
    return this.node(start, { kind: 'cast', operand, typeName: parts.join(' ') });
  }
}

/** Parses a script of zero or more `;`-separated statements. */
export function parse(source: string): Statement[] {
  return new Parser(source).parseScript();
}

/** Parses a single expression. Offsets in the result are relative to `SELECT ` + source. */
export function parseExpression(source: string): Expr {
  const statements = parse(`SELECT ${source}`);
  const first = statements[0];
  if (statements.length !== 1 || first?.kind !== 'select' || first.columns.length !== 1) {
    throw new SqlError('expected a single expression');
  }
  const column = first.columns[0]!;
  if (column.kind !== 'expr') throw new SqlError('expected a single expression');
  return column.expr;
}
