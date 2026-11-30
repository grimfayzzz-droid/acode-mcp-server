import pino, { type DestinationStream, type Logger } from 'pino';
import { SERVICE_NAME, SERVICE_VERSION } from '../config/env.js';
import type { LogLevel, NodeEnv } from '../types/index.js';

export interface CreateLoggerOptions {
  readonly level: LogLevel;
  readonly nodeEnv: NodeEnv;
  readonly destination?: DestinationStream;
}

const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'token',
  'tokenHash',
  'bearerToken',
  'password',
  'MCP_BEARER_TOKEN',
  '*.token',
  '*.tokenHash',
  '*.bearerToken',
  '*.password',
  '*.authorization'
];

/**
 * Creates a structured JSON Pino logger with strict token/header redaction.
 * Avoids worker-thread transports (like pino-pretty) for minimal memory footprint
 * and predictable behavior on Alpine Linux ARM64 / Android PRoot.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level: options.level,
    base: {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      env: options.nodeEnv
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]'
    },
    formatters: {
      level(label) {
        return { level: label };
      }
    },
    serializers: {
      err(err: unknown) {
        if (!(err instanceof Error)) {
          return { message: String(err) };
        }
        return {
          type: err.name,
          message: err.message,
          ...(options.nodeEnv === 'development' && err.stack ? { stack: err.stack } : {})
        };
      }
    }
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}
