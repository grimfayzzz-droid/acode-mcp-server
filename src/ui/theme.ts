/**
 * Small, dependency-free ANSI toolkit shared by the boot animation and the
 * interactive terminal dashboard.
 */

const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export const RESET = '\x1b[0m';
export const BOLD = '\x1b[1m';
export const DIM = '\x1b[2m';

/** 256-colour palette when the terminal advertises support. */
const PALETTE_256 = {
  cyan: '\x1b[38;5;51m',
  green: '\x1b[38;5;46m',
  magenta: '\x1b[38;5;201m',
  white: '\x1b[38;5;255m',
  grey: '\x1b[38;5;244m',
  orange: '\x1b[38;5;208m',
  yellow: '\x1b[38;5;220m',
  red: '\x1b[38;5;203m',
  blue: '\x1b[38;5;39m'
} as const;

/** Conservative 16-colour fallback for minimal terminals. */
const PALETTE_16 = {
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  magenta: '\x1b[35m',
  white: '\x1b[97m',
  grey: '\x1b[90m',
  orange: '\x1b[33m',
  yellow: '\x1b[93m',
  red: '\x1b[31m',
  blue: '\x1b[34m'
} as const;

export type ThemeColor = keyof typeof PALETTE_256;

export interface Theme {
  readonly enabled: boolean;
  readonly color256: boolean;
  color(name: ThemeColor): string;
  paint(name: ThemeColor, text: string, options?: { bold?: boolean; dim?: boolean }): string;
}

export function createTheme(enabled: boolean, color256: boolean): Theme {
  const palette = color256 ? PALETTE_256 : PALETTE_16;
  return {
    enabled,
    color256,
    color(name) {
      return enabled ? palette[name] : '';
    },
    paint(name, text, options = {}) {
      if (!enabled) {
        return text;
      }
      const prefix = `${options.bold ? BOLD : ''}${options.dim ? DIM : ''}${palette[name]}`;
      return `${prefix}${text}${RESET}`;
    }
  };
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

/** Removes control characters that could corrupt the terminal layout. */
export function sanitizeText(text: string): string {
  return text.replace(ANSI_PATTERN, '').replace(CONTROL_PATTERN, '').replace(/[\r\n\t]+/g, ' ');
}

export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }

  let output = '';
  let visible = 0;
  let index = 0;

  while (index < text.length && visible < maxWidth) {
    if (text[index] === '\x1b') {
      const match = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(index));
      if (match) {
        output += match[0];
        index += match[0].length;
        continue;
      }
    }
    const char = text[index] ?? '';
    output += char;
    visible += 1;
    index += 1;
  }

  return output;
}

export function padVisible(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleLength(text)));
}

export function truncatePlain(text: string, maxWidth: number): string {
  const clean = sanitizeText(text);
  if (clean.length <= maxWidth) {
    return clean;
  }
  if (maxWidth <= 1) {
    return clean.slice(0, Math.max(0, maxWidth));
  }
  return `${clean.slice(0, maxWidth - 1)}…`;
}

export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

export function formatUptime(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return `${days}d ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function shortSessionId(sessionId: string): string {
  return sessionId.length <= 8 ? sessionId : sessionId.slice(0, 8);
}
