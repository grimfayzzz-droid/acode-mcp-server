import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { json as expressJson, type Request, type Response } from 'express';
import type { Logger } from 'pino';
import { securityHeadersMiddleware } from './config/security.js';
import { LIFECYCLE_EVENTS } from './core/monitor.js';
import { LabError } from './core/lab-store.js';
import { SeekerLinkError } from './core/seeker-links.js';
import { SeekerConfigError, mergeSeekerSiteConfig } from './core/seeker-site.js';
import { createServiceBundle } from './core/services.js';
import { createBearerAuthMiddleware } from './middleware/auth.js';
import { McpSessionManager, createMcpHttpRouter } from './transport/http.js';
import {
  labServerMeta,
  parseFingerprintPayload,
  parsePhishEventPayload,
  renderLabErrorPage,
  renderLabFingerprintPage,
  renderLabPhishPage,
  renderLabPhishSuccessPage
} from './web/lab-pages.js';
import {
  parseDevicePayload,
  parseLocationPayload,
  renderSeekerEditorPage,
  renderSeekerErrorPage,
  renderSeekerLinkPage
} from './web/seeker-link-page.js';
import { logSeekerData, logSeekerSiteReady } from './web/seeker-summary.js';
import { seekerEditUrl, seekerMapsUrl, seekerShareUrl } from './web/seeker-urls.js';
import type { AppConfig, HealthResponse, McpAppContext } from './types/index.js';
import { createErrorHandler, notFoundHandler } from './utils/errors.js';

const EDIT_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function editKeyOf(value: unknown): string {
  return typeof value === 'string' && EDIT_KEY_PATTERN.test(value) ? value : '';
}

/**
 * Small per-address limiter for the unauthenticated seeker endpoints. The link
 * token is already a capability, but write endpoints should not be sprayable.
 */
function createPublicWriteLimiter(maxRequests = 60, windowMs = 60_000) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: () => void): void => {
    const now = Date.now();
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    bucket.count += 1;
    if (bucket.count > maxRequests) {
      res.status(429).json({ error: 'rate_limited', message: 'Too many requests, try again later' });
      return;
    }

    if (buckets.size > 5_000) {
      for (const [bucketKey, entry] of buckets) {
        if (entry.resetAt <= now) buckets.delete(bucketKey);
      }
    }
    next();
  };
}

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

  const seekerWriteLimiter = createPublicWriteLimiter();
  const labWriteLimiter = createPublicWriteLimiter(180);

  // Consent-based location check and editable public page: no Bearer auth. The
  // token is a short-lived capability created by a seeker MCP tool.
  app.get('/seeker/:token', (req: Request, res: Response) => {
    const token = typeof req.params.token === 'string' ? req.params.token : '';
    const record = services.seekerLinks.get(token);
    res.status(record ? 200 : 404).type('html').send(renderSeekerLinkPage(record, token));
  });

  app.post('/seeker/:token/location', seekerWriteLimiter, expressJson({ limit: '4kb' }), (req: Request, res: Response) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token : '';
      const location = parseLocationPayload(req.body);
      const record = services.seekerLinks.complete(token, location);
      logSeekerData(logger, config, record);
      res.status(200).json({
        status: 'ok',
        token: record.token,
        completedAt: new Date().toISOString(),
        mapUrl: seekerMapsUrl(location.latitude, location.longitude)
      });
    } catch (error) {
      const code = error instanceof SeekerLinkError ? error.code : 'invalid_request';
      res.status(code === 'link_not_found' ? 404 : 400).json({
        error: code,
        message: error instanceof Error ? error.message : 'Invalid location payload'
      });
    }
  });

  // Optional device summary. Sent only after the visitor explicitly opts in on
  // the page; the server never infers it from requests or stores raw IPs.
  app.post('/seeker/:token/device', seekerWriteLimiter, expressJson({ limit: '8kb' }), (req: Request, res: Response) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token : '';
      const existing = services.seekerLinks.get(token);
      if (!existing) {
        throw new SeekerLinkError('link_not_found', 'Seeker link not found or expired');
      }
      if (existing.status !== 'pending') {
        throw new SeekerLinkError('link_already_completed', 'This seeker link has already been completed');
      }
      if (!existing.site || !existing.site.collectDeviceInfo) {
        throw new SeekerLinkError('device_disabled', 'Device information is disabled for this link');
      }
      const device = parseDevicePayload(req.body);
      const record = services.seekerLinks.recordDevice(token, device);
      logSeekerData(logger, config, record);
      res.status(200).json({
        status: 'ok',
        token: record.token,
        capturedAt: record.device?.capturedAt ?? device.capturedAt
      });
    } catch (error) {
      const code = error instanceof SeekerLinkError ? error.code : 'invalid_device';
      res.status(code === 'link_not_found' ? 404 : 400).json({
        error: code,
        message: error instanceof Error ? error.message : 'Invalid device payload'
      });
    }
  });

  // Web editor. It requires the edit key created alongside the site; the public
  // share link alone can never change the page.
  app.get('/seeker/:token/edit', (req: Request, res: Response) => {
    const token = typeof req.params.token === 'string' ? req.params.token : '';
    const key = editKeyOf(req.query.key);
    const record = key ? services.seekerLinks.getForEdit(token, key) : null;
    if (!record || !record.site) {
      res.status(404).type('html').send(renderSeekerErrorPage(
        'Halaman edit tidak ditemukan',
        'Token atau edit key tidak valid, atau link sudah kedaluwarsa.'
      ));
      return;
    }
    res.status(200).type('html').send(
      renderSeekerEditorPage(record, token, key, seekerShareUrl(config, token))
    );
  });

  app.post('/seeker/:token/edit', seekerWriteLimiter, expressJson({ limit: '16kb' }), (req: Request, res: Response) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token : '';
      const body = (req.body ?? {}) as { key?: unknown; site?: unknown };
      const key = editKeyOf(body.key);
      const current = key ? services.seekerLinks.getForEdit(token, key) : null;
      if (!current || !current.site) {
        throw new SeekerLinkError('edit_forbidden', 'Edit key is invalid for this seeker link');
      }

      const site = mergeSeekerSiteConfig(current.site, body.site);
      const record = services.seekerLinks.updateSite(token, key, site);
      logSeekerSiteReady(logger, config, record);
      res.status(200).json({
        status: 'ok',
        shareUrl: seekerShareUrl(config, token),
        editUrl: seekerEditUrl(config, token, key),
        mapsUrl: record.location
          ? seekerMapsUrl(record.location.latitude, record.location.longitude)
          : null,
        site: record.site,
        data: {
          location: record.location,
          device: record.device
        }
      });
    } catch (error) {
      if (error instanceof SeekerConfigError) {
        res.status(400).json({ error: 'invalid_site', issues: error.issues, message: error.message });
        return;
      }
      const code = error instanceof SeekerLinkError ? error.code : 'invalid_request';
      res.status(code === 'link_not_found' ? 404 : 400).json({
        error: code,
        message: error instanceof Error ? error.message : 'Invalid site payload'
      });
    }
  });

  // Lab-only surfaces. These are deliberately separate from seeker: they are
  // short-lived capability links for self-testing fingerprinting and phishing
  // mechanics. The phish page accepts events and input lengths only; credential
  // values are never accepted or stored.
  app.get('/lab/fp/:token', (req: Request, res: Response) => {
    const token = typeof req.params.token === 'string' ? req.params.token : '';
    const record = services.lab.getFingerprint(token);
    res.status(record ? 200 : 404).type('html').send(
      record
        ? renderLabFingerprintPage(record)
        : renderLabErrorPage('Halaman tidak ditemukan', 'Token lab tidak valid atau sudah kedaluwarsa.')
    );
  });

  app.post('/lab/fp/:token/data', labWriteLimiter, expressJson({ limit: '96kb' }), (req: Request, res: Response) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token : '';
      const { tier, data } = parseFingerprintPayload(req.body);
      const record = services.lab.recordFingerprint(token, tier, data, labServerMeta(req));
      res.status(200).json({
        status: 'ok',
        token: record.token,
        tier,
        capturedAt: new Date().toISOString()
      });
    } catch (error) {
      const code = error instanceof LabError ? error.code : 'invalid_payload';
      res.status(code === 'lab_not_found' ? 404 : 400).json({
        error: code,
        message: error instanceof Error ? error.message : 'Invalid lab payload'
      });
    }
  });

  app.get('/lab/phish/:token', (req: Request, res: Response) => {
    const token = typeof req.params.token === 'string' ? req.params.token : '';
    const record = services.lab.getPhish(token);
    res.status(record ? 200 : 404).type('html').send(
      record
        ? renderLabPhishPage(record)
        : renderLabErrorPage('Halaman tidak ditemukan', 'Token simulasi tidak valid atau sudah kedaluwarsa.')
    );
  });

  app.get('/lab/phish/:token/success', (req: Request, res: Response) => {
    const token = typeof req.params.token === 'string' ? req.params.token : '';
    const record = services.lab.getPhish(token);
    res.status(record ? 200 : 404).type('html').send(
      record
        ? renderLabPhishSuccessPage(record)
        : renderLabErrorPage('Halaman tidak ditemukan', 'Token simulasi tidak valid atau sudah kedaluwarsa.')
    );
  });

  app.post('/lab/phish/:token/event', labWriteLimiter, expressJson({ limit: '32kb' }), (req: Request, res: Response) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token : '';
      const event = parsePhishEventPayload(req.body);
      const record = services.lab.recordPhishEvent(token, event, labServerMeta(req));
      res.status(200).json({
        status: 'ok',
        token: record.token,
        type: event.type,
        at: record.lastSeenAt
      });
    } catch (error) {
      const code = error instanceof LabError ? error.code : 'invalid_payload';
      res.status(code === 'lab_not_found' ? 404 : 400).json({
        error: code,
        message: error instanceof Error ? error.message : 'Invalid lab event'
      });
    }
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
      services.seekerLinks.close();
      services.lab.close();
      await sessionManager.closeAll();
    }
  };
}
