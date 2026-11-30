import type { DestinationStream } from 'pino';
import { formatLogRecord, type FormattedLogEvent, type LogRecord } from '../ui/log-format.js';
import type { NdjsonFileSink } from './log-files.js';

export type ConsoleLogSink = (line: string, event: FormattedLogEvent | null) => void;

export interface LogRouterOptions {
  readonly serverFile?: NdjsonFileSink;
  readonly auditFile?: NdjsonFileSink;
  readonly consoleSink?: ConsoleLogSink;
  readonly eventSink?: (event: FormattedLogEvent) => void;
  readonly now?: () => number;
}

/**
 * Pino DestinationStream that fans one NDJSON record out to:
 *   1. the full server log file,
 *   2. the dedicated audit file (when `audit: true`),
 *   3. the dashboard event store,
 *   4. the console (NDJSON or pretty) when the dashboard is disabled.
 *
 * Pino still handles redaction before this sees a record.
 */
export class LogRouter implements DestinationStream {
  private buffer = '';

  constructor(private readonly options: LogRouterOptions = {}) {}

  write(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  async flush(): Promise<void> {
    if (this.buffer.trim().length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.handleLine(line);
    }

    await Promise.all([this.options.serverFile?.flush(), this.options.auditFile?.flush()]);
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trimEnd();
    if (line.trim().length === 0) {
      return;
    }

    let record: LogRecord | null = null;
    let event: FormattedLogEvent | null = null;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        record = parsed as LogRecord;
        event = formatLogRecord(record, this.options.now?.() ?? Date.now());
      }
    } catch {
      // Never let a malformed line (or a third-party stdout write) break logging.
    }

    try {
      this.options.serverFile?.writeLine(line);
      if (record?.audit === true) {
        this.options.auditFile?.writeLine(line);
      }
    } catch {
      // Filesystem failures are non-fatal; console/dashboard output continues.
    }

    if (event) {
      try {
        this.options.eventSink?.(event);
      } catch {
        // Dashboard state must never break request handling.
      }
    }

    try {
      this.options.consoleSink?.(line, event);
    } catch {
      // EPIPE / closed terminal: keep serving.
    }
  }
}
