#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from './engine/database.js';
import { createServer } from './server.js';

const USAGE = `Usage: node dist/src/serve.js [--db FILE] [--port PORT]

  --db FILE     database file (default: data/quarry.db; ":memory:" for a throwaway one)
  --port PORT   port on 127.0.0.1 to listen on (default: 4280)`;

function main(argv: string[]): void {
  let path = 'data/quarry.db';
  let port = 4280;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) path = argv[++i]!;
    else if (arg === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else {
      console.log(USAGE);
      process.exitCode = arg === '--help' || arg === '-h' ? 0 : 2;
      return;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('serve: --port must be a number between 1 and 65535');
    process.exitCode = 2;
    return;
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

  const db = Database.open(path);
  const server = createServer(db);
  server.listen(port, '127.0.0.1', () => {
    console.log(`QuarryDB console: http://127.0.0.1:${port}/  (database: ${path})`);
  });
  const stop = (): void => {
    server.close();
    db.close();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main(process.argv.slice(2));
