import type { LogLevel } from '../types/index.js';
import { formatClock, sanitizeText, type Theme, type ThemeColor } from './theme.js';

export interface LogRecord {
  readonly [key: string]: unknown;
}

export interface FormattedLogEvent {
  readonly timestamp: number;
  readonly level: LogLevel;
  readonly category: string;
  readonly message: string;
  readonly meta: string;
  /** Stable key used to aggregate repeated events in the dashboard. */
  readonly aggregateKey: string;
  readonly audit: boolean;
  readonly record: LogRecord;
}

const LEVEL_NAMES: Record<number, LogLevel> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal'
};

const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: 99
};

export function normalizeLevel(value: unknown): LogLevel {
  if (typeof value === 'number') {
    return LEVEL_NAMES[value] ?? 'info';
  }
  if (typeof value === 'string') {
    const normalized = value.toLowerCase();
    if (normalized in LEVEL_RANK) {
      return normalized as LogLevel;
    }
  }
  return 'info';
}

function textField(record: LogRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value === 'string') {
    return sanitizeText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

function numberField(record: LogRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function errorMessage(record: LogRecord): string | undefined {
  const err = record.err;
  if (typeof err === 'string') {
    return sanitizeText(err);
  }
  if (err && typeof err === 'object') {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') {
      return sanitizeText(message);
    }
  }
  return undefined;
}

function durationText(record: LogRecord): string | undefined {
  const duration = numberField(record, 'durationMs');
  if (duration === undefined) {
    return undefined;
  }
  return duration < 1000 ? `${Math.round(duration)}ms` : `${(duration / 1000).toFixed(2)}s`;
}

function shortId(id: string | undefined): string | undefined {
  if (!id) {
    return undefined;
  }
  return id.length <= 8 ? id : id.slice(0, 8);
}

function uniqueMeta(parts: ReadonlyArray<string | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(' · ');
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Converts a Pino NDJSON record into a single safe dashboard/console line.
 * Never executes or trusts record content: control characters and ANSI are
 * stripped before rendering.
 */
export function formatLogRecord(record: LogRecord, now = Date.now()): FormattedLogEvent {
  const timestamp = parseTimestamp(record.time, now);
  const level = normalizeLevel(record.level);
  const rawMessage = typeof record.msg === 'string' ? sanitizeText(record.msg) : '(log event)';
  const audit = record.audit === true;

  let category = 'LOG';
  let message = rawMessage;
  let meta = '';
  let aggregateByMessageOnly = false;

  if (audit) {
    category = 'AUDIT';
    const operation = textField(record, 'operation') ?? 'operation';
    const result = textField(record, 'result') ?? 'unknown';
    message = `${operation} ${result}`;
    meta = uniqueMeta([
      textField(record, 'clientId'),
      textField(record, 'workspace'),
      durationText(record),
      textField(record, 'errorCode')
    ]);
    aggregateByMessageOnly = false;
  } else if (rawMessage === 'HTTP request completed') {
    category = 'HTTP';
    const method = textField(record, 'method') ?? 'GET';
    const path = textField(record, 'path') ?? '/';
    const status = textField(record, 'statusCode') ?? '---';
    message = `${status} ${method} ${path}`;
    meta = uniqueMeta([durationText(record)]);
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'MCP session initialized') {
    category = 'MCP';
    message = 'session opened';
    meta = uniqueMeta([
      textField(record, 'clientId'),
      shortId(textField(record, 'sessionId'))
    ]);
  } else if (rawMessage === 'Closing MCP session') {
    category = 'MCP';
    const reason = textField(record, 'reason') ?? 'closed';
    message = `session closed (${reason})`;
    meta = uniqueMeta([
      textField(record, 'clientId'),
      shortId(textField(record, 'sessionId'))
    ]);
    // Shutdown/TTL bursts collapse into one `×N` row regardless of session id.
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'Closing all active MCP sessions') {
    category = 'MCP';
    const count = textField(record, 'count') ?? '0';
    message = `closing ${count} session${count === '1' ? '' : 's'}`;
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'Acode MCP Server listening') {
    category = 'SYSTEM';
    const host = textField(record, 'host') ?? '127.0.0.1';
    const port = textField(record, 'port') ?? '?';
    const endpoint = textField(record, 'endpoint') ?? '/mcp';
    message = 'listener online';
    meta = uniqueMeta([`${host}:${port}${endpoint}`]);
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'Seeker site ready') {
    category = 'LOG';
    const shareUrl = textField(record, 'shareUrl') ?? '';
    const mapsUrl = textField(record, 'mapsUrl');
    message = `seeker site ready · ${shareUrl}`;
    meta = uniqueMeta([
      textField(record, 'summary'),
      mapsUrl ? `maps: ${mapsUrl}` : 'maps: menunggu lokasi'
    ]);
  } else if (rawMessage === 'Seeker data received') {
    category = 'LOG';
    const shareUrl = textField(record, 'shareUrl') ?? '';
    const mapsUrl = textField(record, 'mapsUrl');
    message = `seeker data · ${textField(record, 'summary') ?? 'data diterima'}`;
    meta = uniqueMeta([shareUrl, mapsUrl ? `maps: ${mapsUrl}` : '']);
  } else if (rawMessage === 'Initiating graceful shutdown') {
    category = 'SYSTEM';
    message = `shutting down (${textField(record, 'reason') ?? 'manual'})`;
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'Graceful shutdown complete') {
    category = 'SYSTEM';
    message = 'shutdown complete';
    aggregateByMessageOnly = true;
  } else if (rawMessage === 'Rejected request without Authorization header') {
    category = 'AUTH';
    message = 'missing bearer token';
    meta = textField(record, 'remoteAddress') ?? '';
  } else if (rawMessage === 'Rejected request with malformed Authorization header') {
    category = 'AUTH';
    message = 'malformed bearer token';
    meta = textField(record, 'remoteAddress') ?? '';
  } else if (rawMessage === 'Rejected request with invalid or revoked Bearer token') {
    category = 'AUTH';
    message = 'invalid or revoked token';
    meta = textField(record, 'remoteAddress') ?? '';
  } else if (rawMessage === 'MCP Streamable HTTP transport error') {
    category = 'MCP';
    message = 'transport error';
    meta = uniqueMeta([errorMessage(record), shortId(textField(record, 'sessionId'))]);
  } else if (level === 'error' || level === 'fatal') {
    category = 'ERROR';
    message = rawMessage;
    meta = uniqueMeta([errorMessage(record)]);
  } else if (level === 'warn') {
    category = 'WARN';
    message = rawMessage;
    meta = uniqueMeta([errorMessage(record)]);
  } else {
    meta = uniqueMeta([
      textField(record, 'clientId'),
      textField(record, 'sessionId')
    ]);
  }

  const aggregateKey =
    aggregateByMessageOnly || category === 'HTTP'
      ? `${category}\u0000${level}\u0000${message}`
      : `${category}\u0000${level}\u0000${message}\u0000${meta}`;

  return {
    timestamp,
    level,
    category,
    message,
    meta,
    aggregateKey,
    audit,
    record
  };
}

const CATEGORY_COLORS = {
  AUDIT: 'magenta',
  HTTP: 'cyan',
  MCP: 'blue',
  SYSTEM: 'white',
  AUTH: 'yellow',
  WARN: 'yellow',
  ERROR: 'red',
  LOG: 'grey'
} as const;

export function categoryColor(category: string): ThemeColor {
  return CATEGORY_COLORS[category as keyof typeof CATEGORY_COLORS] ?? 'grey';
}

/** Formats one event as a compact, single-line console row. */
export function formatLogLine(event: FormattedLogEvent, theme: Theme): string {
  const levelColor: ThemeColor =
    event.level === 'error' || event.level === 'fatal'
      ? 'red'
      : event.level === 'warn'
        ? 'yellow'
        : categoryColor(event.category);
  const badge = theme.paint(levelColor, event.category.padEnd(6), { bold: true });
  const clock = theme.paint('grey', formatClock(event.timestamp));
  const meta = event.meta ? `  ${theme.paint('grey', event.meta, { dim: true })}` : '';
  return `${clock}  ${badge} ${event.message}${meta}`;
}

/** Plain-text variant used in tests and when colour is unavailable. */
export function formatLogLinePlain(event: FormattedLogEvent): string {
  const meta = event.meta ? `  ${event.meta}` : '';
  return `${formatClock(event.timestamp)}  ${event.category.padEnd(6)} ${event.message}${meta}`;
}

export function isAtLeastLevel(level: LogLevel, minimum: LogLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[minimum];
}
