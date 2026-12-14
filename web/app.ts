// Browser side of the QuarryDB console. Talks to the local server's JSON API
// and builds every element with textContent, never innerHTML.

export {};

interface WireValue {
  t: 'null' | 'integer' | 'real' | 'text';
  v: string | null;
}

interface WireResult {
  kind: 'create_table' | 'drop_table' | 'insert' | 'select' | 'update' | 'delete';
  columns: string[];
  rows: WireValue[][];
  changes: number;
  rowCount: number;
  truncated: boolean;
}

interface WireError {
  message: string;
  line: number | null;
  column: number | null;
}

interface TableInfo {
  name: string;
  sql: string;
  rowCount: number;
  columns: { name: string; type: string; notNull: boolean; primaryKey: boolean }[];
}

const EXAMPLES: { label: string; sql: string }[] = [
  { label: 'Cheapest books in stock', sql: 'SELECT title, price, stock\nFROM books\nWHERE stock > 0\nORDER BY price, title\nLIMIT 10;' },
  { label: 'Search titles with LIKE', sql: "SELECT id, title, published\nFROM books\nWHERE title LIKE '%river%'\nORDER BY published DESC;" },
  { label: 'CASE and string functions', sql: "SELECT upper(substr(title, 1, 12)) AS short_title,\n       CASE WHEN price >= 20 THEN 'premium' ELSE 'standard' END AS tier,\n       round(price * 1.18, 2) AS price_with_tax\nFROM books\nORDER BY id\nLIMIT 8;" },
  { label: 'Update, then check', sql: "UPDATE books SET stock = stock + 5 WHERE genre = 'poetry';\nSELECT title, stock FROM books WHERE genre = 'poetry' ORDER BY title;" },
  { label: 'Constraint error', sql: "INSERT INTO authors (id, name, country) VALUES (1, 'Duplicate Id', 'Nowhere');" },
  { label: 'Not supported yet', sql: 'SELECT genre, count(*) FROM books GROUP BY genre;' },
];

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

const editor = byId<HTMLTextAreaElement>('editor');
const runButton = byId<HTMLButtonElement>('run');
const clearButton = byId<HTMLButtonElement>('clear');
const statusLine = byId<HTMLSpanElement>('status');
const resultsBox = byId<HTMLDivElement>('results');
const tablesList = byId<HTMLUListElement>('tables');
const historyList = byId<HTMLUListElement>('history');
const examplesList = byId<HTMLUListElement>('examples');
const dbPath = byId<HTMLSpanElement>('db-path');

const queryHistory: string[] = [];

async function loadSchema(): Promise<void> {
  try {
    const response = await fetch('/api/schema');
    const data = (await response.json()) as { path: string; tables: TableInfo[] };
    dbPath.textContent = data.path;
    renderTables(data.tables);
  } catch {
    tablesList.replaceChildren(element('li', 'muted', 'Could not load the schema.'));
  }
}

function renderTables(tables: TableInfo[]): void {
  if (tables.length === 0) {
    tablesList.replaceChildren(element('li', 'muted', 'No tables yet. Try CREATE TABLE, or run npm run seed.'));
    return;
  }
  tablesList.replaceChildren(
    ...tables.map((table) => {
      const item = element('li');
      const name = element('button', 'table-name', table.name);
      name.type = 'button';
      name.title = `Show rows of ${table.name}`;
      name.addEventListener('click', () => {
        editor.value = `SELECT * FROM ${table.name} LIMIT 100;`;
        void run();
      });
      const count = element('span', 'row-count', `${table.rowCount} row${table.rowCount === 1 ? '' : 's'}`);
      const columns = element('ul', 'columns');
      for (const c of table.columns) {
        const li = element('li', c.primaryKey ? 'pk' : undefined, `${c.name} ${c.type}`.trim() + (c.primaryKey ? ' (key)' : ''));
        columns.append(li);
      }
      item.append(name, count, columns);
      return item;
    }),
  );
}

function renderExamples(): void {
  examplesList.replaceChildren(
    ...EXAMPLES.map((example) => {
      const li = element('li');
      const button = element('button', undefined, example.label);
      button.type = 'button';
      button.title = example.sql;
      button.addEventListener('click', () => {
        editor.value = example.sql;
        editor.focus();
      });
      li.append(button);
      return li;
    }),
  );
}

function remember(sql: string): void {
  const trimmed = sql.trim();
  const existing = queryHistory.indexOf(trimmed);
  if (existing !== -1) queryHistory.splice(existing, 1);
  queryHistory.unshift(trimmed);
  queryHistory.length = Math.min(queryHistory.length, 20);
  historyList.replaceChildren(
    ...queryHistory.map((entry) => {
      const li = element('li');
      const button = element('button', undefined, entry.replace(/\s+/g, ' '));
      button.type = 'button';
      button.title = entry;
      button.addEventListener('click', () => {
        editor.value = entry;
        editor.focus();
      });
      li.append(button);
      return li;
    }),
  );
}

function describe(result: WireResult): string {
  switch (result.kind) {
    case 'select':
      return result.truncated
        ? `${result.rowCount} rows (showing the first ${result.rows.length})`
        : `${result.rowCount} row${result.rowCount === 1 ? '' : 's'}`;
    case 'create_table':
      return 'Table created';
    case 'drop_table':
      return 'Table dropped';
    default:
      return `${result.kind.toUpperCase()}: ${result.changes} row${result.changes === 1 ? '' : 's'} changed`;
  }
}

function renderResult(result: WireResult): HTMLElement {
  const card = element('section', 'result');
  card.append(element('div', 'result-head', describe(result)));
  if (result.kind !== 'select') return card;

  const wrap = element('div', 'table-wrap');
  const table = element('table');
  const head = element('thead');
  const headRow = element('tr');
  for (const name of result.columns) headRow.append(element('th', undefined, name));
  head.append(headRow);
  const body = element('tbody');
  for (const row of result.rows) {
    const tr = element('tr');
    for (const cell of row) {
      const td = element('td', cell.t, cell.v ?? 'NULL');
      td.title = cell.t;
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  card.append(wrap);
  return card;
}

/** Moves the editor's cursor to the line and column an error points at. */
function selectErrorPosition(error: WireError): void {
  if (error.line === null || error.column === null) return;
  const lines = editor.value.split('\n');
  let offset = 0;
  for (let i = 0; i < error.line - 1 && i < lines.length; i++) offset += lines[i]!.length + 1;
  offset += error.column - 1;
  editor.focus();
  editor.setSelectionRange(offset, offset + 1);
}

async function run(): Promise<void> {
  const sql = editor.value;
  if (sql.trim() === '') return;
  runButton.disabled = true;
  statusLine.textContent = 'Running…';
  try {
    const response = await fetch('/api/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
    });
    const data = (await response.json()) as { results?: WireResult[]; elapsedMs?: number; error?: WireError };
    remember(sql);
    if (data.error) {
      resultsBox.replaceChildren(element('div', 'error', `Error: ${data.error.message}`));
      statusLine.textContent = 'Failed';
      selectErrorPosition(data.error);
    } else {
      const results = data.results ?? [];
      resultsBox.replaceChildren(...results.map(renderResult));
      const plural = results.length === 1 ? '' : 's';
      statusLine.textContent = `${results.length} statement${plural} in ${(data.elapsedMs ?? 0).toFixed(1)} ms`;
    }
    await loadSchema();
  } catch {
    resultsBox.replaceChildren(element('div', 'error', 'Could not reach the QuarryDB server. Is it still running?'));
    statusLine.textContent = 'Offline';
  } finally {
    runButton.disabled = false;
  }
}

editor.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void run();
  } else if (event.key === 'Tab' && !event.shiftKey) {
    event.preventDefault();
    editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
  }
});
runButton.addEventListener('click', () => void run());
clearButton.addEventListener('click', () => {
  resultsBox.replaceChildren();
  statusLine.textContent = '';
});

renderExamples();
void loadSchema();
