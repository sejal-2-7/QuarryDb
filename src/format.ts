import type { StatementResult } from './engine/database.js';
import { toText, type SqlValue } from './engine/values.js';

export function displayValue(value: SqlValue): string {
  return value === null ? 'NULL' : toText(value)!;
}

/** Width of a string in a terminal, counting each code point as one column. */
function width(text: string): number {
  return Array.from(text).length;
}

function pad(text: string, size: number, right: boolean): string {
  const gap = ' '.repeat(Math.max(0, size - width(text)));
  return right ? gap + text : text + gap;
}

/** Renders rows as an ASCII table; numbers are right-aligned. */
export function formatTable(rawColumns: string[], rows: SqlValue[][]): string {
  const columns = rawColumns.map((c) => c.replace(/\n/g, '\\n'));
  const cells = rows.map((row) => row.map((v) => displayValue(v).replace(/\n/g, '\\n')));
  const widths = columns.map((c, i) => Math.max(width(c), ...cells.map((row) => width(row[i]!))));
  const line = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
  const header = `| ${columns.map((c, i) => pad(c, widths[i]!, false)).join(' | ')} |`;
  const body = cells.map(
    (row, r) =>
      `| ${row
        .map((cell, i) => {
          const v = rows[r]![i]!;
          return pad(cell, widths[i]!, typeof v === 'bigint' || typeof v === 'number');
        })
        .join(' | ')} |`,
  );
  return [line, header, line, ...body, line].join('\n');
}

export function formatCsv(columns: string[], rows: SqlValue[][]): string {
  const quote = (text: string): string => (/[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const lines = [columns.map(quote).join(',')];
  for (const row of rows) lines.push(row.map((v) => (v === null ? '' : quote(toText(v)!))).join(','));
  return lines.join('\n');
}

export function formatResult(result: StatementResult, mode: 'table' | 'csv' = 'table'): string {
  if (result.kind === 'select') {
    if (mode === 'csv') return formatCsv(result.columns, result.rows);
    const count = `(${result.rows.length} row${result.rows.length === 1 ? '' : 's'})`;
    return result.rows.length === 0 && result.columns.length === 0
      ? count
      : `${formatTable(result.columns, result.rows)}\n${count}`;
  }
  if (result.kind === 'create_table' || result.kind === 'drop_table') return 'OK';
  return `OK, ${result.changes} row${result.changes === 1 ? '' : 's'} changed`;
}
