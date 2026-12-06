import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  LabError,
  type LabFingerprintRecord,
  type LabPhishRecord
} from '../core/lab-store.js';
import type { ToolServices } from '../core/services.js';
import { labFingerprintUrl, labPhishUrl } from '../web/lab-urls.js';
import { audited } from './tool-helpers.js';

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const ttlSchema = z.number().int().min(60_000).max(24 * 60 * 60 * 1000);

const phishPageSchema = z.object({
  brand: z.string().trim().min(1).max(40).optional(),
  headline: z.string().trim().min(1).max(80).optional(),
  subheadline: z.string().trim().max(160).optional(),
  emailLabel: z.string().trim().min(1).max(30).optional(),
  passwordLabel: z.string().trim().min(1).max(30).optional(),
  buttonLabel: z.string().trim().min(1).max(30).optional(),
  successHeadline: z.string().trim().min(1).max(80).optional(),
  successMessage: z.string().trim().max(200).optional(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  theme: z.enum(['dark', 'light']).optional()
});

function fingerprintSummary(
  config: ToolServices['config'],
  record: LabFingerprintRecord
): Record<string, unknown> {
  const status = record.tiers.tier1
    ? 'collected'
    : record.openedAt
      ? 'opened'
      : 'pending';
  return {
    token: record.token,
    label: record.label,
    url: labFingerprintUrl(config, record.token),
    status,
    openedAt: record.openedAt,
    lastSeenAt: record.lastSeenAt,
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    tiers: record.tiers,
    server: record.server,
    clientId: record.clientId
  };
}

function phishSummary(
  config: ToolServices['config'],
  record: LabPhishRecord
): Record<string, unknown> {
  const submitted = record.events.some((event) => event.type === 'submitted');
  const status = submitted ? 'submitted' : record.events.length > 0 ? 'opened' : 'pending';
  return {
    token: record.token,
    label: record.label,
    url: labPhishUrl(config, record.token),
    status,
    eventCount: record.events.length,
    events: record.events,
    page: record.page,
    lastSeenAt: record.lastSeenAt,
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    clientId: record.clientId
  };
}

/**
 * Lab tools for learning client-side fingerprinting and phishing mechanics on
 * your own devices. They are separated from seeker so experiments never mix
 * with consent-based links. The phishing surface records events and input
 * *lengths* only; credential values are never accepted or stored.
 */
export function registerLabTools(server: McpServer, runtime: ToolServices): readonly string[] {
  if (!runtime.client.permissions.includes('web.inspect')) {
    return [];
  }

  const registered: string[] = [];
  const audit = (ctx: ServerContext, operation: string) => ({
    client: runtime.client,
    audit: runtime.audit,
    context: ctx,
    operation
  });

  server.registerTool(
    'lab_fingerprint_publish',
    {
      title: 'Publish a browser fingerprint lab page',
      description:
        'Creates a short-lived lab page that reports what the browser exposes: user agent, client hints, screen, hardware, network, fonts, canvas/WebGL hashes, storage, and optional geolocation/media/sensors/behavior. Use only on devices you own.',
      inputSchema: z.object({
        label: z.string().trim().min(1).max(120).optional(),
        ttlMs: ttlSchema.default(60 * 60 * 1000)
      }),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (args: Record<string, unknown>, ctx: ServerContext) => {
      const { label, ttlMs } = args as { label?: string; ttlMs: number };
      return audited(audit(ctx, 'lab_fingerprint_publish'), () => {
        const record = runtime.lab.createFingerprint(runtime.client.id, {
          ...(label ? { label } : {}),
          ttlMs
        });
        return {
          tool: 'lab_fingerprint_publish',
          ...fingerprintSummary(runtime.config, record),
          instruction: 'Buka URL di perangkat sendiri. Tier 1 terkirim otomatis; Tier 2 butuh klik/izin.',
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_fingerprint_publish');

  server.registerTool(
    'lab_fingerprint_status',
    {
      title: 'Read fingerprint lab results',
      description: 'Returns tier1/tier2/tier3 browser data and server-side request metadata for one lab page owned by this client.',
      inputSchema: z.object({ token: tokenSchema }),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (args: Record<string, unknown>, ctx: ServerContext) => {
      const { token } = args as { token: string };
      return audited(audit(ctx, 'lab_fingerprint_status'), () => {
        const record = runtime.lab.getFingerprintForClient(token, runtime.client.id);
        if (!record) {
          throw new LabError('lab_not_found', 'Lab fingerprint link not found for this client');
        }
        return {
          tool: 'lab_fingerprint_status',
          ...fingerprintSummary(runtime.config, record),
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_fingerprint_status');

  server.registerTool(
    'lab_fingerprint_list',
    {
      title: 'List fingerprint lab pages',
      description: 'Lists every fingerprint lab page owned by this client with status, URLs, and collected tiers.',
      inputSchema: z.object({}),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (_args: Record<string, unknown>, ctx: ServerContext) => {
      return audited(audit(ctx, 'lab_fingerprint_list'), () => {
        const records = runtime.lab.listFingerprints(runtime.client.id);
        return {
          tool: 'lab_fingerprint_list',
          count: records.length,
          links: records.map((record) => fingerprintSummary(runtime.config, record)),
          clientId: runtime.client.id,
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_fingerprint_list');

  server.registerTool(
    'lab_phish_publish',
    {
      title: 'Publish a phishing simulation page',
      description:
        'Creates a generic, realistic-looking login page that records opened/clicked/submitted events plus input lengths only. Credential values are never accepted or stored. Includes a visible simulation notice. Use only for authorized awareness testing on your own devices.',
      inputSchema: z.object({
        label: z.string().trim().min(1).max(120).optional(),
        ttlMs: ttlSchema.default(60 * 60 * 1000),
        page: phishPageSchema.optional()
      }),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (args: Record<string, unknown>, ctx: ServerContext) => {
      const { label, ttlMs, page } = args as {
        label?: string;
        ttlMs: number;
        page?: z.infer<typeof phishPageSchema>;
      };
      return audited(audit(ctx, 'lab_phish_publish'), () => {
        const record = runtime.lab.createPhish(runtime.client.id, {
          ...(label ? { label } : {}),
          ttlMs,
          ...(page ? { page } : {})
        });
        return {
          tool: 'lab_phish_publish',
          ...phishSummary(runtime.config, record),
          instruction: 'Bagikan URL hanya ke perangkat sendiri. Event masuk ke lab_phish_status.',
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_phish_publish');

  server.registerTool(
    'lab_phish_status',
    {
      title: 'Read phishing simulation events',
      description: 'Returns opened/clicked/submitted events, field lengths, device summaries, and server metadata for one simulation page owned by this client. No credential values exist to return.',
      inputSchema: z.object({ token: tokenSchema }),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (args: Record<string, unknown>, ctx: ServerContext) => {
      const { token } = args as { token: string };
      return audited(audit(ctx, 'lab_phish_status'), () => {
        const record = runtime.lab.getPhishForClient(token, runtime.client.id);
        if (!record) {
          throw new LabError('lab_not_found', 'Lab phish link not found for this client');
        }
        return {
          tool: 'lab_phish_status',
          ...phishSummary(runtime.config, record),
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_phish_status');

  server.registerTool(
    'lab_phish_list',
    {
      title: 'List phishing simulation pages',
      description: 'Lists every phishing simulation page owned by this client with event counts and URLs.',
      inputSchema: z.object({}),
      _meta: { category: 'lab', permission: 'web.inspect' }
    } as never,
    async (_args: Record<string, unknown>, ctx: ServerContext) => {
      return audited(audit(ctx, 'lab_phish_list'), () => {
        const records = runtime.lab.listPhish(runtime.client.id);
        return {
          tool: 'lab_phish_list',
          count: records.length,
          links: records.map((record) => phishSummary(runtime.config, record)),
          clientId: runtime.client.id,
          timestamp: new Date().toISOString()
        };
      });
    }
  );
  registered.push('lab_phish_list');

  return registered;
}
