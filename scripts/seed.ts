// Creates a sample database of a made-up bookshop. Every name is invented.
// Usage: node dist/scripts/seed.js [FILE]   (default: data/quarry.db)
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from '../src/engine/database.js';

/** Small deterministic PRNG (mulberry32) so every seed run builds the same data. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Ilona', 'Teodor', 'Maren', 'Ravi', 'Odile', 'Kasimir', 'Noor', 'Bastian', 'Yuki', 'Leander', 'Amara', 'Florin', 'Saskia', 'Tomas', 'Priya', 'Henrik'];
const LAST = ['Varga', 'Lindqvist', 'Okafor', 'Deshmukh', 'Moreau', 'Halloran', 'Castell', 'Nakamura', 'Brandt', 'Ferreira', 'Kowal', 'Ashby', 'Ruiz', 'Petrov', 'Iyer', 'Quill'];
const COUNTRIES = ['India', 'Norway', 'Nigeria', 'France', 'Japan', 'Brazil', 'Poland', 'Ireland', 'Spain', 'Canada'];
const ADJECTIVES = ['Silent', 'Hidden', 'Last', 'Paper', 'Copper', 'Northern', 'Quiet', 'Broken', 'Golden', 'Endless', 'Small', 'Winter'];
const NOUNS = ['River', 'Garden', 'Lantern', 'Harbor', 'Orchard', 'Atlas', 'Clockmaker', 'Island', 'Letters', 'Bridge', 'Monsoon', 'Archive'];
const GENRES = ['fiction', 'poetry', 'history', 'science', 'travel', 'mystery'];

function sqlString(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

export function seed(db: Database, bookCount = 240): void {
  const random = prng(20261215);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

  db.exec(`
    CREATE TABLE authors (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      country TEXT,
      born INTEGER
    );
    CREATE TABLE books (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      genre TEXT NOT NULL,
      published INTEGER,
      price REAL NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0
    );
  `);

  const authorNames = new Set<string>();
  while (authorNames.size < 40) authorNames.add(`${pick(FIRST)} ${pick(LAST)}`);
  const authorRows = [...authorNames].map((name) => {
    const born = 1930 + Math.floor(random() * 70);
    return `(${sqlString(name)}, ${sqlString(pick(COUNTRIES))}, ${random() < 0.1 ? 'NULL' : born})`;
  });
  db.exec(`INSERT INTO authors (name, country, born) VALUES ${authorRows.join(',\n')};`);

  const bookRows: string[] = [];
  for (let i = 0; i < bookCount; i++) {
    const title = random() < 0.5 ? `The ${pick(ADJECTIVES)} ${pick(NOUNS)}` : `${pick(NOUNS)} of the ${pick(ADJECTIVES)} ${pick(NOUNS)}`;
    const author = 1 + Math.floor(random() * authorNames.size);
    const published = random() < 0.05 ? 'NULL' : String(1960 + Math.floor(random() * 66));
    const price = (4 + Math.floor(random() * 3200) / 100).toFixed(2);
    const stock = Math.floor(random() * 30);
    bookRows.push(`(${sqlString(title)}, ${author}, ${sqlString(pick(GENRES))}, ${published}, ${price}, ${stock})`);
  }
  db.exec(`INSERT INTO books (title, author_id, genre, published, price, stock) VALUES ${bookRows.join(',\n')};`);
}

function main(): void {
  const path = process.argv[2] ?? 'data/quarry.db';
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) unlinkSync(path);
  const db = Database.open(path);
  seed(db);
  const counts = db.schema().map((t) => `${t.name}: ${t.rowCount} rows`).join(', ');
  console.log(`Seeded ${path} (${counts})`);
}

if (process.argv[1]?.endsWith('seed.js')) main();
