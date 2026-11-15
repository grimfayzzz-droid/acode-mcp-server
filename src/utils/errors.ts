import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly jsonRpcCode?: number;

  constructor(statusCode: number, code: string, message: string, jsonRpcCode?: number) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.jsonRpcCode = jsonRpcCode;
  }
}

export class AuthenticationError extends AppError {
  constructor(message = 'Invalid or missing bearer token') {
    super(401, 'unauthorized', message);
    this.name = 'AuthenticationError';
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = 'Request payload exceeds configured size limit') {
    super(413, 'payload_too_large', message, -32000);
    this.name = 'PayloadTooLargeError';
  }
}

export class SessionCapacityError extends AppError {
  constructor(message = 'Maximum concurrent MCP sessions reached') {
    super(503, 'session_capacity_exceeded', message, -32000);
    this.name = 'SessionCapacityError';
  }
}

export interface JsonRpcErrorPayload {
  readonly jsonrpc: '2.0';
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
  readonly id: null;
}

export function buildJsonRpcError(code: number, message: string): JsonRpcErrorPayload {
  return {
    jsonrpc: '2.0',
    error: {
      code,
      message
    },
    id: null
  };
}

function isBodyParserSyntaxError(err: unknown): err is SyntaxError & { status?: number; type?: string } {
  if (!(err instanceof SyntaxError)) {
    return false;
  }
  const candidate = err as unknown as { status?: unknown };
  return typeof candidate.status === 'number' && candidate.status === 400;
}

function isBodyParserTooLargeError(err: unknown): err is Error & { status?: number; type?: string } {
  if (!(err instanceof Error)) {
    return false;
  }
  const candidate = err as { status?: unknown; statusCode?: unknown; type?: unknown };
  return candidate.type === 'entity.too.large' || candidate.status === 413 || candidate.statusCode === 413;
}

/**
 * Fallback 404 handler for unknown HTTP paths.
 */
export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: 'not_found',
    message: `Route ${req.method} ${req.path} does not exist`
  });
}

/**
 * Centralized Express error handler.
 * Logs structured error details server-side and returns sanitized JSON responses
 * without ever exposing internal stack traces, file paths, or secrets.
 */
export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (res.headersSent) {
      logger.error({ err, method: req.method, path: req.path }, 'Error occurred after response headers were sent');
      return;
    }

    if (isBodyParserTooLargeError(err)) {
      logger.warn({ method: req.method, path: req.path }, 'Rejected oversized HTTP request body');
      res.status(413).json(buildJsonRpcError(-32000, 'Payload Too Large: Request body exceeds configured limit'));
      return;
    }

    if (isBodyParserSyntaxError(err)) {
      logger.warn({ method: req.method, path: req.path }, 'Rejected malformed JSON request body');
      res.status(400).json(buildJsonRpcError(-32700, 'Parse error: Invalid JSON payload'));
      return;
    }

    if (err instanceof AppError) {
      logger.warn(
        { method: req.method, path: req.path, statusCode: err.statusCode, code: err.code },
        err.message
      );

      if (err.jsonRpcCode !== undefined) {
        res.status(err.statusCode).json(buildJsonRpcError(err.jsonRpcCode, err.message));
        return;
      }

      res.status(err.statusCode).json({
        error: err.code,
        message: err.message
      });
      return;
    }

    logger.error({ err, method: req.method, path: req.path }, 'Unhandled server error');
    res.status(500).json(buildJsonRpcError(-32603, 'Internal server error'));
  };
}
