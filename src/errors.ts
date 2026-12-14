/** Where in the SQL text something went wrong (1-based). */
export interface SourcePosition {
  offset: number;
  line: number;
  column: number;
}

/**
 * Every error the engine raises on purpose is a SqlError, so callers can tell
 * a user mistake (bad SQL, constraint violation) apart from a bug.
 */
export class SqlError extends Error {
  readonly position: SourcePosition | undefined;

  constructor(message: string, position?: SourcePosition) {
    super(position ? `${message} (line ${position.line}, column ${position.column})` : message);
    this.name = 'SqlError';
    this.position = position;
  }
}

/** Turns a character offset into a line/column pair for error messages. */
export function positionAt(source: string, offset: number): SourcePosition {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { offset, line, column };
}
