import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import {
  McpServer,
  isInitializeRequest,
  isJsonContentType
} from '@modelcontextprotocol/server';
import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { ClientRegistry } from '../auth/client-registry.js';
import { LIFECYCLE_EVENTS, type ExecutionMonitor } from '../core/monitor.js';
import { createToolServices, installAllTools, type ServiceBundle } from '../core/services.js';
import type {
  AppConfig,
  AuthenticatedClient,
  SessionRecord,
  SessionSummary
} from '../types/index.js';
import { SessionCapacityError, buildJsonRpcError } from '../utils/errors.js';
import type { WebSecurityService } from '../web/security-client.js';
import type { WorkspaceRegistry } from '../workspace/workspace-service.js';

/**
 * Creates a per-session McpServer bound to one authenticated client identity.
 * Tools are registered according to that client's permissions.
 */
export function createMcpServerInstance(
  config: AppConfig,
  client: AuthenticatedClient,
  services: ServiceBundle
): McpServer {
  const server = new McpServer(
    {
      name: config.serviceName,
      version: config.serviceVersion
    },
    {
      capabilities: {
        tools: {},
        logging: {}
      }
    }
  );

  installAllTools(server, createToolServices(services, client));
  return server;
}

/**
 * Manages active Streamable HTTP MCP sessions with TTL reaping,
 * bounded capacity for mobile hardware, deterministic shutdown cleanup,
 * and strict ownership checks so one client cannot use another client's
 * session identifier.
 */
export class McpSessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly maxSessions: number;
  private readonly sessionTtlMs: number;
  private readonly logger: Logger;
  private readonly monitor?: ExecutionMonitor;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(options: { maxSessions: number; sessionTtlMs: number; logger: Logger; monitor?: ExecutionMonitor }) {
    this.maxSessions = options.maxSessions;
    this.sessionTtlMs = options.sessionTtlMs;
    this.logger = options.logger;
    this.monitor = options.monitor;

    const sweepIntervalMs = Math.min(Math.max(Math.floor(this.sessionTtlMs / 4), 5000), 60_000);
    this.cleanupTimer = setInterval(() => {
      void this.reapExpiredSessions();
    }, sweepIntervalMs);
    this.cleanupTimer.unref();
  }

  get size(): number {
    return this.sessions.size;
  }

  getForClient(sessionId: string, clientId: string): SessionRecord | undefined {
    const record = this.sessions.get(sessionId);
    if (!record || record.clientId !== clientId) {
      return undefined;
    }

    if (Date.now() - record.lastActivityAt > this.sessionTtlMs) {
      void this.closeSession(sessionId, 'expired');
      return undefined;
    }

    record.lastActivityAt = Date.now();
    return record;
  }

  /** Read-only projection used by the terminal dashboard. */
  snapshot(): readonly SessionSummary[] {
    return Array.from(this.sessions.values(), (record) => ({
      id: record.id,
      clientId: record.clientId,
      createdAt: record.createdAt,
      lastActivityAt: record.lastActivityAt
    }));
  }

  async register(record: SessionRecord): Promise<void> {
    if (this.sessions.size >= this.maxSessions) {
      await this.reapExpiredSessions();
    }

    if (this.sessions.size >= this.maxSessions) {
      throw new SessionCapacityError();
    }

    this.sessions.set(record.id, record);
    this.monitor?.emit({
      type: LIFECYCLE_EVENTS.CLIENT_CONNECTED,
      clientId: record.clientId,
      sessionId: record.id,
      detail: `${record.clientId} connected`
    });
    this.logger.info(
      {
        sessionId: record.id,
        clientId: record.clientId,
        activeSessions: this.sessions.size
      },
      'MCP session initialized'
    );
  }

  async ensureCapacity(): Promise<void> {
    if (this.sessions.size >= this.maxSessions) {
      await this.reapExpiredSessions();
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new SessionCapacityError();
    }
  }

  async closeSession(sessionId: string, reason = 'closed'): Promise<void> {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return;
    }

    this.sessions.delete(sessionId);
    this.monitor?.emit({
      type: LIFECYCLE_EVENTS.CLIENT_DISCONNECTED,
      clientId: record.clientId,
      sessionId,
      detail: `${record.clientId} disconnected (${reason})`
    });
    this.logger.info(
      {
        sessionId,
        clientId: record.clientId,
        reason,
        activeSessions: this.sessions.size
      },
      'Closing MCP session'
    );

    await Promise.allSettled([
      record.transport.close(),
      record.server.close()
    ]);
  }

  async reapExpiredSessions(): Promise<number> {
    const now = Date.now();
    const expiredIds: string[] = [];

    for (const [sessionId, record] of this.sessions.entries()) {
      if (now - record.lastActivityAt > this.sessionTtlMs) {
        expiredIds.push(sessionId);
      }
    }

    for (const sessionId of expiredIds) {
      await this.closeSession(sessionId, 'ttl_expired');
    }

    return expiredIds.length;
  }

  async closeAll(): Promise<void> {
    clearInterval(this.cleanupTimer);

    const activeIds = Array.from(this.sessions.keys());
    if (activeIds.length === 0) {
      return;
    }

    this.logger.info({ count: activeIds.length }, 'Closing all active MCP sessions');
    await Promise.allSettled(activeIds.map((sessionId) => this.closeSession(sessionId, 'shutdown')));
  }
}

function getHeaderSessionId(req: Request): string | undefined {
  const raw = req.headers['mcp-session-id'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

function acceptsStreamableHttp(req: Request): boolean {
  const accept = req.headers.accept;
  if (typeof accept !== 'string') {
    return false;
  }
  return accept.includes('application/json') && accept.includes('text/event-stream');
}

function resolveClient(req: Request, registry: ClientRegistry): AuthenticatedClient | undefined {
  const clientId = req.auth?.clientId;
  if (!clientId) {
    return undefined;
  }
  return registry.getClient(clientId);
}

/**
 * Creates the Express Router serving the single Streamable HTTP MCP endpoint (`/mcp`).
 * Legacy HTTP+SSE endpoints are intentionally not implemented.
 */
export function createMcpHttpRouter(
  config: AppConfig,
  logger: Logger,
  sessionManager: McpSessionManager,
  services: ServiceBundle
): Router {
  const router = Router();

  router.post(config.endpoint, async (req: Request, res: Response, next) => {
    try {
      if (!isJsonContentType(req.headers['content-type'] ?? null)) {
        res.status(415).json(buildJsonRpcError(-32000, 'Unsupported Media Type: Content-Type must be application/json'));
        return;
      }

      if (!acceptsStreamableHttp(req)) {
        res.status(406).json(
          buildJsonRpcError(-32000, 'Not Acceptable: Client must accept both application/json and text/event-stream')
        );
        return;
      }

      const client = resolveClient(req, services.clients);
      if (!client) {
        res.status(401).json(buildJsonRpcError(-32001, 'Authentication context is missing'));
        return;
      }

      const sessionId = getHeaderSessionId(req);

      if (sessionId) {
        const existing = sessionManager.getForClient(sessionId, client.id);
        if (!existing) {
          res.status(404).json(buildJsonRpcError(-32001, 'Session not found'));
          return;
        }

        await existing.transport.handleRequest(req, res, req.body);
        return;
      }

      if (!isInitializeRequest(req.body)) {
        res.status(400).json(buildJsonRpcError(-32000, 'Bad Request: No valid Mcp-Session-Id provided'));
        return;
      }

      await sessionManager.ensureCapacity();

      const server = createMcpServerInstance(config, client, services);
      let transport: NodeStreamableHTTPServerTransport;

      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        maxRequestBodySize: config.requestSizeLimitBytes,
        onsessioninitialized: async (newSessionId) => {
          const now = Date.now();
          await sessionManager.register({
            id: newSessionId,
            clientId: client.id,
            server,
            transport,
            createdAt: now,
            lastActivityAt: now
          });
        },
        onsessionclosed: async (closedSessionId) => {
          await sessionManager.closeSession(closedSessionId, 'client_delete');
        }
      });

      transport.onerror = (error) => {
        logger.error(
          { err: error, sessionId: transport.sessionId, clientId: client.id },
          'MCP Streamable HTTP transport error'
        );
      };

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) {
          void sessionManager.closeSession(sid, 'transport_closed');
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      next(error);
    }
  });

  router.get(config.endpoint, async (req: Request, res: Response, next) => {
    try {
      const client = resolveClient(req, services.clients);
      if (!client) {
        res.status(401).json(buildJsonRpcError(-32001, 'Authentication context is missing'));
        return;
      }

      const sessionId = getHeaderSessionId(req);
      if (!sessionId) {
        res.status(400).json(buildJsonRpcError(-32000, 'Bad Request: Mcp-Session-Id header is required'));
        return;
      }

      const existing = sessionManager.getForClient(sessionId, client.id);
      if (!existing) {
        res.status(404).json(buildJsonRpcError(-32001, 'Session not found'));
        return;
      }

      await existing.transport.handleRequest(req, res);
    } catch (error) {
      next(error);
    }
  });

  router.delete(config.endpoint, async (req: Request, res: Response, next) => {
    try {
      const client = resolveClient(req, services.clients);
      if (!client) {
        res.status(401).json(buildJsonRpcError(-32001, 'Authentication context is missing'));
        return;
      }

      const sessionId = getHeaderSessionId(req);
      if (!sessionId) {
        res.status(400).json(buildJsonRpcError(-32000, 'Bad Request: Mcp-Session-Id header is required'));
        return;
      }

      const existing = sessionManager.getForClient(sessionId, client.id);
      if (!existing) {
        res.status(404).json(buildJsonRpcError(-32001, 'Session not found'));
        return;
      }

      await existing.transport.handleRequest(req, res);
    } catch (error) {
      next(error);
    }
  });

  router.all(config.endpoint, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'GET, POST, DELETE');
    res.status(405).json(buildJsonRpcError(-32000, 'Method not allowed'));
  });

  return router;
}
