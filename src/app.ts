import { createMcpExpressApp } from '@modelcontextprotocol/express';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { securityHeadersMiddleware } from './config/security.js';
import { LIFECYCLE_EVENTS } from './core/monitor.js';
import { createServiceBundle } from './core/services.js';
import { createBearerAuthMiddleware } from './middleware/auth.js';
import { McpSessionManager, createMcpHttpRouter } from './transport/http.js';
import type { AppConfig, HealthResponse, McpAppContext } from './types/index.js';
import { createErrorHandler, notFoundHandler } from './utils/errors.js';

/**
 * Builds the Express application with DNS rebinding protection,
 * security headers, health check, per-client Bearer auth, Streamable HTTP MCP
 * endpoint, permission-gated tools, and safe error handling.
 */
export function createApp(config: AppConfig, logger: Logger): McpAppContext {
  const startedAtMs = Date.now();
  const services = createServiceBundle(config, logger);

  services.monitor.emit({
    type: LIFECYCLE_EVENTS.SYSTEM_INITIALIZING,
    detail: `${config.serviceName} v${config.serviceVersion}`
  });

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
    logger,
    monitor: services.monitor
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

  app.use(config.endpoint, createBearerAuthMiddleware(services.clients, logger));
  app.use(
    createMcpHttpRouter(config, logger, sessionManager, services)
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return {
    app,
    getActiveSessionCount: () => sessionManager.size,
    getSessionSnapshot: () => sessionManager.snapshot(),
    monitor: services.monitor,
    registry: services.registry,
    close: async () => {
      services.monitor.emit({ type: LIFECYCLE_EVENTS.SYSTEM_SHUTDOWN, detail: 'http server closing' });
      services.backgrounds.stopAll();
      services.processes.terminateAll();
      await sessionManager.closeAll();
    }
  };
}
