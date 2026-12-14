import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { Database, MEMORY } from './engine/database.js';
import { SqlError } from './errors.js';
import { formatResult } from './format.js';
import { tokenize } from './sql/lexer.js';

const HELP = `Usage: quarry [FILE] [-c SQL]

  FILE      database file to open (created on first write). Default: in-memory.
  -c SQL    run SQL, print the results and exit.

With no -c and input piped in, runs the piped SQL and exits.
In the interactive shell, end each statement with ";". Dot commands:

  .help              show this help
  .tables            list tables
  .schema [TABLE]    show CREATE TABLE statements
  .mode table|csv    choose the output format
  .timer on|off      show how long each statement took
  .read FILE         run the SQL in FILE
  .quit              leave the shell`;

interface ShellState {
  db: Database;
  mode: 'table' | 'csv';
  timer: boolean;
}

/** True when `sql` holds at least one statement and ends with ";" outside any quote. */
export function isCompleteStatement(sql: string): boolean {
  try {
    const tokens = tokenize(sql);
    const last = tokens[tokens.length - 2];
    return last !== undefined && last.type === 'operator' && last.value === ';';
  } catch (error) {
    // An unterminated string or comment means "keep reading".
    if (error instanceof SqlError && /unterminated/.test(error.message)) return false;
    return true;
  }
}

function runSql(state: ShellState, sql: string, out: (text: string) => void): boolean {
  try {
    const started = performance.now();
    const results = state.db.exec(sql);
    const elapsed = performance.now() - started;
    for (const result of results) out(formatResult(result, state.mode));
    if (state.timer) out(`Run time: ${elapsed.toFixed(3)} ms`);
    return true;
  } catch (error) {
    if (error instanceof SqlError) {
      out(`Error: ${error.message}`);
      return false;
    }
    throw error;
  }
}

/** Handles a dot command. Returns false when the shell should exit. */
export function dotCommand(state: ShellState, line: string, out: (text: string) => void): boolean {
  const [command, ...args] = line.trim().split(/\s+/);
  switch (command) {
    case '.quit':
    case '.exit':
      return false;
    case '.help':
      out(HELP);
      break;
    case '.tables': {
      const names = state.db.schema().map((t) => t.name);
      out(names.length ? names.join('  ') : '(no tables)');
      break;
    }
    case '.schema': {
      const wanted = args[0]?.toLowerCase();
      const tables = state.db.schema().filter((t) => !wanted || t.name.toLowerCase() === wanted);
      out(tables.length ? tables.map((t) => `${t.sql};`).join('\n') : '(no tables)');
      break;
    }
    case '.mode':
      if (args[0] === 'table' || args[0] === 'csv') state.mode = args[0];
      else out('Usage: .mode table|csv');
      break;
    case '.timer':
      if (args[0] === 'on' || args[0] === 'off') state.timer = args[0] === 'on';
      else out('Usage: .timer on|off');
      break;
    case '.read':
      if (!args[0]) {
        out('Usage: .read FILE');
        break;
      }
      try {
        runSql(state, readFileSync(args.join(' '), 'utf8'), out);
      } catch (error) {
        out(`Error: ${(error as Error).message}`);
      }
      break;
    default:
      out(`Unknown command ${command}. Type .help for help.`);
  }
  return true;
}

export function main(argv: string[]): void {
  let path = MEMORY;
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      console.log(HELP);
      return;
    }
    if (arg === '-c') {
      command = argv[++i] ?? null;
      if (command === null) {
        console.error('quarry: -c needs an SQL argument');
        process.exitCode = 2;
        return;
      }
    } else if (path === MEMORY) {
      path = arg;
    } else {
      console.error(`quarry: unexpected argument ${arg}`);
      process.exitCode = 2;
      return;
    }
  }

  let db: Database;
  try {
    db = Database.open(path);
  } catch (error) {
    console.error(`quarry: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const state: ShellState = { db, mode: 'table', timer: false };
  const out = (text: string): void => console.log(text);

  if (command !== null) {
    if (!runSql(state, command, out)) process.exitCode = 1;
    return;
  }
  if (!process.stdin.isTTY) {
    const input = readFileSync(0, 'utf8');
    if (!runSql(state, input, out)) process.exitCode = 1;
    return;
  }

  console.log(`QuarryDB 0.1.0 — ${path === MEMORY ? 'in-memory database' : path}\nType .help for help.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'quarry> ' });
  let buffer = '';
  rl.prompt();
  rl.on('line', (line) => {
    if (buffer === '' && line.trim().startsWith('.')) {
      if (!dotCommand(state, line, out)) {
        rl.close();
        return;
      }
      rl.prompt();
      return;
    }
    buffer += (buffer ? '\n' : '') + line;
    if (buffer.trim() === '') {
      buffer = '';
    } else if (isCompleteStatement(buffer)) {
      runSql(state, buffer, out);
      buffer = '';
    }
    rl.setPrompt(buffer ? '   ...> ' : 'quarry> ');
    rl.prompt();
  });
  rl.on('close', () => {
    db.close();
    console.log('');
  });
}
