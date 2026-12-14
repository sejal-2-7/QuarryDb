import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { request } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { Database } from '../src/engine/database.js';
import { createServer, MAX_BODY_BYTES, MAX_ROWS_PER_RESULT } from '../src/server.js';

const db = Database.open();
const server = createServer(db);
let port = 0;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const query = (sql: string): Promise<Reply> => call('POST', '/api/query', JSON.stringify({ sql }));

describe('web console API', () => {
  test('runs SQL and returns typed cells', async () => {
    const reply = await query("CREATE TABLE t (a INTEGER, b TEXT); INSERT INTO t VALUES (9007199254740993, 'x'), (NULL, 'y'); SELECT a, b, 1.5 FROM t ORDER BY b");
    assert.equal(reply.status, 200);
    const data = JSON.parse(reply.body);
    assert.equal(data.results.length, 3);
    assert.equal(data.results[1].changes, 2);
    assert.deepEqual(data.results[2].columns, ['a', 'b', '1.5']);
    assert.deepEqual(data.results[2].rows[0], [
      { t: 'integer', v: '9007199254740993' },
      { t: 'text', v: 'x' },
      { t: 'real', v: '1.5' },
    ]);
    assert.deepEqual(data.results[2].rows[1][0], { t: 'null', v: null });
  });

  test('reports SQL errors with a position', async () => {
    const reply = await query('SELECT 1 +');
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body).error, { message: 'incomplete input (line 1, column 11)', line: 1, column: 11 });
  });

  test('caps the rows it sends back', async () => {
    const values = Array.from({ length: MAX_ROWS_PER_RESULT + 5 }, (_, i) => `(${i})`).join(',');
    await query(`CREATE TABLE many (n); INSERT INTO many VALUES ${values}`);
    const data = JSON.parse((await query('SELECT n FROM many')).body);
    assert.equal(data.results[0].rows.length, MAX_ROWS_PER_RESULT);
    assert.equal(data.results[0].rowCount, MAX_ROWS_PER_RESULT + 5);
    assert.equal(data.results[0].truncated, true);
  });

  test('describes the schema', async () => {
    const data = JSON.parse((await call('GET', '/api/schema')).body);
    assert.equal(data.path, ':memory:');
    assert.ok(data.tables.some((t: { name: string }) => t.name === 't'));
  });

  test('rejects bad requests', async () => {
    assert.equal((await call('POST', '/api/query', 'not json')).status, 400);
    assert.equal((await call('POST', '/api/query', JSON.stringify({ sql: 5 }))).status, 400);
    assert.equal((await call('POST', '/api/query', JSON.stringify({ sql: 'SELECT 1' }), { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await call('GET', '/api/query')).status, 405);
    assert.equal((await call('POST', '/api/query', 'x'.repeat(MAX_BODY_BYTES + 1))).status, 413);
  });

  test('refuses other origins and unexpected Host headers', async () => {
    const crossOrigin = await call('POST', '/api/query', JSON.stringify({ sql: 'SELECT 1' }), { Origin: 'http://evil.example' });
    assert.equal(crossOrigin.status, 403);
    const sameOrigin = await call('POST', '/api/query', JSON.stringify({ sql: 'SELECT 1' }), { Origin: `http://127.0.0.1:${port}` });
    assert.equal(sameOrigin.status, 200);
    const rebinding = await call('GET', '/api/schema', undefined, { Host: `evil.example:${port}` });
    assert.equal(rebinding.status, 421);
  });

  test('serves only its own static files, with security headers', async () => {
    const page = await call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.body, /QuarryDB console/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/web/index.html', '/dist/src/server.js', '/etc/passwd']) {
      assert.equal((await call('GET', path)).status, 404, path);
    }
  });
});
