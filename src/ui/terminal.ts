/**
 * Dependency-free terminal capability detection and safe ANSI writing.
 *
 * The dashboard must never assume a desktop terminal: Acode's xterm.js can
 * report stale/zero dimensions, omit SIGWINCH, and close pipes unexpectedly.
 * Everything here is defensive and degrades to a conservative 80x24 viewport.
 */

export interface TerminalLike {
  write(chunk: string): boolean | void;
  columns?: number;
  rows?: number;
  isTTY?: boolean;
  on?(event: 'error', listener: (error: unknown) => void): unknown;
  off?(event: 'error', listener: (error: unknown) => void): unknown;
}

export interface TerminalCapabilities {
  readonly isTTY: boolean;
  readonly interactive: boolean;
  readonly color: boolean;
  readonly color256: boolean;
  readonly unicode: boolean;
  readonly alternateScreen: boolean;
  readonly columns: number;
  readonly rows: number;
}

export interface ResolveTerminalOptions {
  readonly stream?: TerminalLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
}

const MIN_COLUMNS = 20;
const MAX_COLUMNS = 320;
const MIN_ROWS = 8;
const MAX_ROWS = 120;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function positiveInteger(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : undefined;
}

/**
 * Reads the current viewport. Acode sometimes reports 0 or keeps a stale value
 * after the soft keyboard opens, so every call is clamped and re-read.
 */
export function readTerminalSize(
  stream: TerminalLike = process.stdout,
  env: NodeJS.ProcessEnv = process.env
): { columns: number; rows: number } {
  const columns =
    positiveInteger(stream.columns) ?? positiveInteger(env.COLUMNS) ?? 80;
  const rows = positiveInteger(stream.rows) ?? positiveInteger(env.LINES) ?? 24;

  return {
    columns: clamp(columns, MIN_COLUMNS, MAX_COLUMNS),
    rows: clamp(rows, MIN_ROWS, MAX_ROWS)
  };
}

export function resolveTerminalCapabilities(
  options: ResolveTerminalOptions = {}
): TerminalCapabilities {
  const stream = options.stream ?? process.stdout;
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(stream.isTTY);
  const term = (env.TERM ?? '').toLowerCase();
  const colorTerm = (env.COLORTERM ?? '').toLowerCase();
  const interactive = isTTY && term !== 'dumb' && !env.CI;
  const color = interactive && !env.NO_COLOR;
  const color256 =
    color &&
    (term.includes('256color') ||
      term.includes('truecolor') ||
      colorTerm === 'truecolor' ||
      colorTerm === '24bit');
  const size = readTerminalSize(stream, env);

  return {
    isTTY,
    interactive,
    color,
    color256,
    unicode: interactive && !env.MCP_ASCII,
    alternateScreen: interactive,
    columns: options.columns ? clamp(options.columns, MIN_COLUMNS, MAX_COLUMNS) : size.columns,
    rows: options.rows ? clamp(options.rows, MIN_ROWS, MAX_ROWS) : size.rows
  };
}

export function refreshTerminalSize(
  previous: TerminalCapabilities,
  stream: TerminalLike = process.stdout,
  env: NodeJS.ProcessEnv = process.env
): TerminalCapabilities {
  const size = readTerminalSize(stream, env);
  if (size.columns === previous.columns && size.rows === previous.rows) {
    return previous;
  }
  return { ...previous, ...size };
}

const ESC = '\x1b[';
export const ANSI = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  hideCursor: `${ESC}?25l`,
  showCursor: `${ESC}?25h`,
  alternateScreen: `${ESC}?1049h`,
  normalScreen: `${ESC}?1049l`,
  clear: `${ESC}H${ESC}2J`,
  eraseDown: `${ESC}J`,
  home: `${ESC}H`,
  clearLine: `${ESC}2K`
} as const;

export function moveTo(row: number, column = 1): string {
  return `${ESC}${Math.max(1, row)};${Math.max(1, column)}H`;
}

/**
 * Owns every cursor/screen mutation so restoration can be made idempotent and
 * synchronous on exit. Never enters raw mode: Ctrl+C must remain a SIGINT.
 */
export class TerminalWriter {
  private altScreenActive = false;
  private cursorHidden = false;
  private readonly errorHandler: (error: unknown) => void;

  constructor(readonly stream: TerminalLike = process.stdout) {
    this.errorHandler = (error: unknown) => {
      // A closed terminal/pipe must never crash the MCP server.
      if (isBrokenPipe(error)) {
        return;
      }
    };
    try {
      stream.on?.('error', this.errorHandler);
    } catch {
      // Minimal fake streams used in tests may not implement EventEmitter.
    }
  }

  write(text: string): void {
    if (text.length === 0) {
      return;
    }
    try {
      this.stream.write(text);
    } catch {
      // Ignore EPIPE/EIO: the session can continue serving HTTP clients.
    }
  }

  enterAlternateScreen(): void {
    if (this.altScreenActive) {
      return;
    }
    this.altScreenActive = true;
    this.write(ANSI.alternateScreen);
  }

  exitAlternateScreen(): void {
    if (!this.altScreenActive) {
      return;
    }
    this.altScreenActive = false;
    this.write(ANSI.normalScreen);
  }

  hideCursor(): void {
    if (this.cursorHidden) {
      return;
    }
    this.cursorHidden = true;
    this.write(ANSI.hideCursor);
  }

  showCursor(): void {
    if (!this.cursorHidden) {
      return;
    }
    this.cursorHidden = false;
    this.write(ANSI.showCursor);
  }

  /** Restores cursor, SGR state, and the normal screen buffer. */
  restore(): void {
    this.write(ANSI.reset);
    this.showCursor();
    this.exitAlternateScreen();
  }

  dispose(): void {
    try {
      this.stream.off?.('error', this.errorHandler);
    } catch {
      // Ignore.
    }
  }
}

export function isBrokenPipe(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'EPIPE' || code === 'EIO' || code === 'ERR_STREAM_DESTROYED';
}
