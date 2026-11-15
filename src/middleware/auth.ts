import '@modelcontextprotocol/express';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { extractBearerToken } from '../config/security.js';
import type { ClientRegistry } from '../auth/client-registry.js';

const AUTH_REALM = 'acode-mcp-server';

function sendUnauthorized(res: Response, description: string): void {
  res.setHeader('WWW-Authenticate', `Bearer realm="${AUTH_REALM}", error="invalid_token"`);
  res.status(401).json({
    error: 'invalid_token',
    error_description: description
  });
}

/**
 * Requires a valid per-client Bearer token on protected MCP routes.
 * The raw token is resolved by the client registry and is never retained in
 * request state, logs, errors, or tool responses.
 */
export function createBearerAuthMiddleware(registry: ClientRegistry, logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rawHeader = req.headers.authorization;

    if (!rawHeader) {
      logger.warn({ method: req.method, path: req.path, remoteAddress: req.ip }, 'Rejected request without Authorization header');
      sendUnauthorized(res, 'Missing Authorization Bearer token');
      return;
    }

    const providedToken = extractBearerToken(rawHeader);
    if (!providedToken) {
      logger.warn({ method: req.method, path: req.path, remoteAddress: req.ip }, 'Rejected request with malformed Authorization header');
      sendUnauthorized(res, 'Malformed Authorization header; expected Bearer token');
      return;
    }

    const client = registry.authenticate(providedToken);
    if (!client) {
      logger.warn({ method: req.method, path: req.path, remoteAddress: req.ip }, 'Rejected request with invalid or revoked Bearer token');
      sendUnauthorized(res, 'Invalid Bearer token');
      return;
    }

    // Store only a non-secret marker and resolved identity metadata.
    req.auth = {
      token: 'verified-client-token',
      clientId: client.id,
      scopes: [...client.permissions]
    };

    next();
  };
}
