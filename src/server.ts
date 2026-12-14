import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database, StatementResult } from './engine/database.js';
import { toText, typeOf, type SqlValue } from './engine/values.js';
import { SqlError } from './errors.js';

/** Repository root: this file lives in dist/src/. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The only files the server will ever send. Requests are matched against
 * this table, never mapped onto the file system, so path traversal is impossible.
 */
const STATIC_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: join(ROOT, 'web', 'index.html'), type: 'text/html; charset=utf-8' },
  '/style.css': { file: join(ROOT, 'web', 'style.css'), type: 'text/css; charset=utf-8' },
  '/app.js': { file: join(ROOT, 'dist', 'web', 'app.js'), type: 'text/javascript; charset=utf-8' },
};

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_ROWS_PER_RESULT = 1000;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/** A cell as JSON: the storage class plus its text, so 64-bit integers stay exact. */
export interface WireValue {
  t: 'null' | 'integer' | 'real' | 'text';
  v: string | null;
}

export interface WireResult {
  kind: StatementResult['kind'];
  columns: string[];
  rows: WireValue[][];
  changes: number;
  rowCount: number;
  truncated: boolean;
}

export function toWire(value: SqlValue): WireValue {
  return { t: typeOf(value), v: toText(value) };
}

function wireResult(result: StatementResult): WireResult {
  const rows = result.rows.slice(0, MAX_ROWS_PER_RESULT);
  return {
    kind: result.kind,
    columns: result.columns,
    rows: rows.map((row) => row.map(toWire)),
    changes: result.changes,
    rowCount: result.rows.length,
    truncated: result.rows.length > rows.length,
  };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(data), { 'Cache-Control': 'no-store' });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The web console's backend. Binds to 127.0.0.1 only, and checks the Host and
 * Origin headers so other web pages cannot reach it (DNS rebinding, CSRF).
 */
export function createServer(db: Database): Server {

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = req.headers.host ?? '';
    const port = req.socket.localPort;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      throw new HttpError(421, 'unexpected Host header');
    }

    const url = new URL(req.url ?? '/', `http://${host}`);
    const path = url.pathname;

    if (path === '/api/query') {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST');
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== `http://${host}`) throw new HttpError(403, 'cross-origin request refused');
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new HttpError(415, 'send application/json');
      }
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, 'body is not valid JSON');
      }
      const sql = (body as { sql?: unknown } | null)?.sql;
      if (typeof sql !== 'string') throw new HttpError(400, 'expected {"sql": "..."}');

      const started = performance.now();
      try {
        const results = db.exec(sql).map(wireResult);
        sendJson(res, 200, { results, elapsedMs: performance.now() - started });
      } catch (error) {
        if (!(error instanceof SqlError)) throw error;
        // The request itself was fine, so this is a 200 carrying the SQL error.
        sendJson(res, 200, {
          error: {
            message: error.message,
            line: error.position?.line ?? null,
            column: error.position?.column ?? null,
          },
        });
      }
      return;
    }

    if (path === '/api/schema') {
      if (req.method !== 'GET') throw new HttpError(405, 'use GET');
      sendJson(res, 200, { path: db.path, tables: db.schema() });
      return;
    }

    const entry = STATIC_FILES[path];
    if (!entry) throw new HttpError(404, 'not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'use GET');
    const content = await readFile(entry.file);
    send(res, 200, entry.type, req.method === 'HEAD' ? '' : content, { 'Cache-Control': 'no-cache' });
  };

  return createHttpServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: { message: error.message, line: null, column: null } });
      } else {
        console.error(error);
        sendJson(res, 500, { error: { message: 'internal server error', line: null, column: null } });
      }
    });
  });
}
