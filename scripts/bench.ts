// Baseline performance numbers. The roadmap's speed targets are measured
// against these. Usage: node dist/scripts/bench.js [ROWS]   (default 50000)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/engine/database.js';

function time(label: string, fn: () => unknown, repeat = 1): { label: string; ms: number } {
  const started = performance.now();
  for (let i = 0; i < repeat; i++) fn();
  return { label, ms: (performance.now() - started) / repeat };
}

function main(): void {
  const rows = Number(process.argv[2] ?? 50000);
  const db = Database.open();
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, category INTEGER, price REAL)');

  const results: { label: string; ms: number }[] = [];
  results.push(
    time(`insert ${rows} rows (batches of 500)`, () => {
      for (let start = 0; start < rows; start += 500) {
        const values: string[] = [];
        for (let i = start; i < Math.min(start + 500, rows); i++) {
          values.push(`('item ${i}', ${i % 97}, ${(i % 1000) / 10})`);
        }
        db.exec(`INSERT INTO items (name, category, price) VALUES ${values.join(',')}`);
      }
    }),
  );
  results.push(time('point lookup: WHERE id = ? (full scan today)', () => db.query(`SELECT * FROM items WHERE id = ${rows >> 1}`), 20));
  results.push(time('filter: WHERE category = 7', () => db.query('SELECT * FROM items WHERE category = 7'), 10));
  results.push(time('sort: ORDER BY price DESC LIMIT 10', () => db.query('SELECT * FROM items ORDER BY price DESC LIMIT 10'), 10));
  results.push(time('update 1% of rows', () => db.exec('UPDATE items SET price = price + 1 WHERE category = 3')));

  // On disk, every write rewrites the whole snapshot: this is what the storage milestone fixes.
  const dir = mkdtempSync(join(tmpdir(), 'quarry-bench-'));
  try {
    const file = Database.open(join(dir, 'bench.db'));
    file.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, category INTEGER, price REAL)');
    const values: string[] = [];
    for (let i = 0; i < 10000; i++) values.push(`('item ${i}', ${i % 97}, ${(i % 1000) / 10})`);
    file.exec(`INSERT INTO items (name, category, price) VALUES ${values.join(',')}`);
    results.push(time('file: single-row INSERT into a 10k-row database', () => file.exec("INSERT INTO items (name) VALUES ('x')"), 20));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const width = Math.max(...results.map((r) => r.label.length));
  console.log(`QuarryDB baseline benchmark (${rows} rows, Node ${process.version})\n`);
  for (const r of results) console.log(`${r.label.padEnd(width)}  ${r.ms.toFixed(2).padStart(10)} ms`);
}

main();
