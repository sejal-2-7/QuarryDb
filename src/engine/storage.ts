import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { SqlError } from '../errors.js';
import type { SqlValue } from './values.js';

/**
 * Baseline on-disk format: one JSON snapshot of the whole database, replaced
 * atomically after every statement that changes data.
 *
 * Simple and crash-safe (a reader sees the old file or the new one, never a
 * mix), but every write costs O(database size). The storage-engine milestone
 * in ROADMAP.md replaces this with fixed-size pages and a B-tree.
 */
export const FORMAT_NAME = 'quarrydb-snapshot';
export const FORMAT_VERSION = 1;

/** Integers are tagged so they survive JSON without losing 64-bit precision. */
type EncodedValue = null | string | { i: string } | { r: number | 'Infinity' | '-Infinity' };

export interface SnapshotTable {
  sql: string;
  /** Each row is [rowid, ...column values]. */
  rows: [string, ...EncodedValue[]][];
}

export interface Snapshot {
  format: typeof FORMAT_NAME;
  version: typeof FORMAT_VERSION;
  tables: SnapshotTable[];
}

export function encodeValue(value: SqlValue): EncodedValue {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'bigint') return { i: value.toString() };
  if (value === Infinity) return { r: 'Infinity' };
  if (value === -Infinity) return { r: '-Infinity' };
  return { r: value };
}

export function decodeValue(encoded: unknown): SqlValue {
  if (encoded === null || typeof encoded === 'string') return encoded;
  if (typeof encoded === 'object' && encoded !== null) {
    if ('i' in encoded && typeof encoded.i === 'string' && /^-?\d+$/.test(encoded.i)) return BigInt(encoded.i);
    if ('r' in encoded) {
      if (encoded.r === 'Infinity') return Infinity;
      if (encoded.r === '-Infinity') return -Infinity;
      if (typeof encoded.r === 'number') return encoded.r;
    }
  }
  throw new SqlError('database file is corrupt: bad value');
}

export function readSnapshot(path: string): Snapshot | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SqlError(`file is not a QuarryDB database: ${path}`);
  }
  if (
    typeof data !== 'object' || data === null ||
    (data as { format?: unknown }).format !== FORMAT_NAME ||
    !Array.isArray((data as { tables?: unknown }).tables)
  ) {
    throw new SqlError(`file is not a QuarryDB database: ${path}`);
  }
  const version = (data as { version?: unknown }).version;
  if (version !== FORMAT_VERSION) {
    throw new SqlError(`unsupported QuarryDB file version ${String(version)} (expected ${FORMAT_VERSION})`);
  }
  return data as Snapshot;
}

/** Writes to a temporary file, flushes it to disk, then renames it over the old file. */
export function writeSnapshotAtomically(path: string, snapshot: Snapshot): void {
  const temp = `${path}.tmp-${process.pid}`;
  const body = JSON.stringify(snapshot);
  const fd = openSync(temp, 'w', 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // nothing to clean up
    }
    throw error;
  }
  closeSync(fd);
  renameSync(temp, path);
  // Make the rename itself durable. Not every platform lets us fsync a directory.
  try {
    const dirFd = openSync(dirname(path), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // best effort
  }
}
