import { createMcpExpressApp } from '@modelcontextprotocol/express';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { AuditLogger } from './audit/audit-logger.js';
import { ClientRegistry } from './auth/client-registry.js';
import { securityHeadersMiddleware } from './config/security.js';
import { createBearerAuthMiddleware } from './middleware/auth.js';
import { McpSessionManager, createMcpHttpRouter } from './transport/http.js';
import type { AppConfig, HealthResponse, McpAppContext } from './types/index.js';
import { createErrorHandler, notFoundHandler } from './utils/errors.js';
import { WebAccountStore } from './web/account-store.js';
import { WebSecurityService } from './web/security-client.js';
import { WorkspaceRegistry } from './workspace/workspace-service.js';

/**
 * Builds the Express application with DNS rebinding protection,
 * security headers, health check, per-client Bearer auth, Streamable HTTP MCP
 * endpoint, permission-gated workspace tools, and safe error handling.
 */
export function createApp(config: AppConfig, logger: Logger): McpAppContext {
  const startedAtMs = Date.now();
  const clientRegistry = new ClientRegistry(config.clients);
  const workspaceRegistry = new WorkspaceRegistry(config.workspaces);
  const webService = new WebSecurityService(config.webTargets, {
    accountStore: new WebAccountStore(config.webAccountsFile)
  });
  const audit = new AuditLogger(logger);

  const app = createMcpExpressApp({
    host: config.host,
    jsonLimit: config.requestSizeLimit
  });

  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);

  // Minimal structured HTTP request telemetry without logging Authorization or payloads.
  app.use((req: Request, res: Response, next) => {
    const reqStart = Date.now();
    res.on('finish', () => {
      logger.info(
        {
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
          durationMs: Date.now() - reqStart
        },
        'HTTP request completed'
      );
    });
    next();
  });

  const sessionManager = new McpSessionManager({
    maxSessions: config.maxSessions,
    sessionTtlMs: config.sessionTtlMs,
    logger
  });

  app.get('/health', (_req: Request, res: Response) => {
    const payload: HealthResponse = {
      status: 'ok',
      service: config.serviceName,
      version: config.serviceVersion,
      transport: 'streamable-http',
      endpoint: config.endpoint,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      activeSessions: sessionManager.size,
      timestamp: new Date().toISOString()
    };
    res.status(200).json(payload);
  });

  app.use(config.endpoint, createBearerAuthMiddleware(clientRegistry, logger));
  app.use(createMcpHttpRouter(config, logger, sessionManager, clientRegistry, workspaceRegistry, audit, webService));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return {
    app,
    getActiveSessionCount: () => sessionManager.size,
    close: async () => {
      await sessionManager.closeAll();
    }
  };
}
