import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SeekerLinkError, type SeekerLinkRecord } from '../core/seeker-links.js';
import {
  createSeekerSiteConfig,
  mergeSeekerSiteConfig,
  seekerSiteUpdateSchema
} from '../core/seeker-site.js';
import type { ToolServices } from '../core/services.js';
import type { AppConfig } from '../types/index.js';
import { audited } from './tool-helpers.js';
import { GeoapifyGeocoder } from '../web/geoapify-geocoder.js';
import { logSeekerSiteReady } from '../web/seeker-summary.js';
import {
  seekerEditUrl,
  seekerMapsSearchUrl,
  seekerMapsUrl,
  seekerShareUrl
} from '../web/seeker-urls.js';

function mapsSearchUrl(address: string): string {
  return seekerMapsSearchUrl(address);
}

function recordSummary(config: AppConfig, record: SeekerLinkRecord): Record<string, unknown> {
  return {
    token: record.token,
    status: record.status,
    label: record.label,
    shareUrl: seekerShareUrl(config, record.token),
    editUrl: record.editKey ? seekerEditUrl(config, record.token, record.editKey) : null,
    mapUrl: record.location
      ? seekerMapsUrl(record.location.latitude, record.location.longitude)
      : null,
    location: record.location
      ? {
          ...record.location,
          mapUrl: seekerMapsUrl(record.location.latitude, record.location.longitude)
        }
      : null,
    device: record.device,
    site: record.site,
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    clientId: record.clientId
  };
}

/**
 * Seeker tools: a minimal connectivity probe and a read-only geocoding helper
 * that turns an address/text query into coordinates and a map link.
 * Neither tool reads files, runs commands, or exposes the Geoapify API key.
 */
export function registerSeekerTools(server: McpServer, runtime: ToolServices): readonly string[] {
  const registered: string[] = [];

  const audit = (ctx: ServerContext, operation: string) => ({
    client: runtime.client,
    audit: runtime.audit,
    context: ctx,
    operation
  });

  server.registerTool(
    'seeker',
    {
      title: 'Seeker echo/ping',
      description: 'Echoes a short message with client/session metadata. Intended for MCP connectivity tests; no filesystem or network access.',
      inputSchema: z.object({ message: z.string().min(1).max(1000).default('ping') }),
      _meta: { category: 'diagnostics' }
    } as never,
    async (args: Record<string, unknown>, ctx: ServerContext) => {
      const { message } = args as { message: string };
      return audited(audit(ctx, 'seeker'), () => ({
        tool: 'seeker',
        echo: message,
        length: message.length,
        clientId: runtime.client.id,
        sessionId: ctx.sessionId ?? null,
        timestamp: new Date().toISOString()
      }));
    }
  );
  registered.push('seeker');

  if (runtime.client.permissions.includes('web.inspect')) {
    const geocoder = new GeoapifyGeocoder(runtime.config.geoapifyApiKey, runtime.destination);

    server.registerTool(
      'seeker_geo',
      {
        title: 'Seeker geolocation link',
        description: 'Geocodes an address/text query via Geoapify and returns coordinates plus a map link. Read-only; without an API key it returns a Maps search link only.',
        inputSchema: z.object({ address: z.string().trim().min(1).max(300) }),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const { address } = args as { address: string };
        return audited(audit(ctx, 'seeker_geo'), async () => {
          if (runtime.config.geoapifyApiKey.length === 0) {
            return {
              tool: 'seeker_geo',
              mode: 'link_only',
              query: address,
              link: mapsSearchUrl(address),
              note: 'Set MCP_GEOAPIFY_API_KEY to resolve coordinates.'
            };
          }

          const location = await geocoder.geocode(address);
          return {
            tool: 'seeker_geo',
            mode: 'geocoded',
            query: address,
            link: location.mapUrl,
            formattedAddress: location.formattedAddress,
            latitude: location.latitude,
            longitude: location.longitude,
            placeId: location.placeId,
            types: location.types,
            clientId: runtime.client.id,
            timestamp: new Date().toISOString()
          };
        });
      }
    );
    registered.push('seeker_geo');

    server.registerTool(
      'seeker_link_create',
      {
        title: 'Create consent-based location link',
        description: 'Creates a short-lived shareable link. The page asks for explicit browser geolocation permission; coordinates are sent back only after approval.',
        inputSchema: z.object({
          label: z.string().trim().min(1).max(120).optional(),
          pageTitle: z.string().trim().min(1).max(80).optional(),
          message: z.string().trim().min(1).max(280).optional(),
          buttonLabel: z.string().trim().min(1).max(60).optional(),
          ttlMs: z.number().int().min(60_000).max(3_600_000).default(600_000)
        }),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const { label, pageTitle, message, buttonLabel, ttlMs } = args as {
          label?: string;
          pageTitle?: string;
          message?: string;
          buttonLabel?: string;
          ttlMs: number;
        };
        return audited(audit(ctx, 'seeker_link_create'), () => {
          const record = runtime.seekerLinks.create(runtime.client.id, {
            ...(label ? { label } : {}),
            ...(pageTitle ? { pageTitle } : {}),
            ...(message ? { message } : {}),
            ...(buttonLabel ? { buttonLabel } : {}),
            ttlMs
          });
          return {
            tool: 'seeker_link_create',
            token: record.token,
            url: seekerShareUrl(runtime.config, record.token),
            status: record.status,
            label: record.label,
            pageTitle: record.pageTitle,
            message: record.message,
            buttonLabel: record.buttonLabel,
            expiresAt: new Date(record.expiresAt).toISOString(),
            instruction: 'Buka URL, tekan tombol di halaman, lalu setujui izin lokasi dari browser.',
            clientId: runtime.client.id,
            timestamp: new Date().toISOString()
          };
        });
      }
    );
    registered.push('seeker_link_create');

    server.registerTool(
      'seeker_link_status',
      {
        title: 'Read seeker link result',
        description: 'Returns the consent result for a link created by this client: pending or completed with coordinates, device summary, and a map link.',
        inputSchema: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/) }),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const { token } = args as { token: string };
        return audited(audit(ctx, 'seeker_link_status'), () => {
          const record = runtime.seekerLinks.getForClient(token, runtime.client.id);
          if (!record) {
            throw new SeekerLinkError('link_not_found', 'Seeker link not found for this client');
          }
          return {
            tool: 'seeker_link_status',
            ...recordSummary(runtime.config, record)
          };
        });
      }
    );
    registered.push('seeker_link_status');

    server.registerTool(
      'seeker_site_publish',
      {
        title: 'Publish an editable seeker site',
        description: 'Creates a shareable seeker page with custom header, nav, theme, and optional device-info collection. Returns the public share URL plus a private edit URL. Location and device data still flow back to this server.',
        inputSchema: z.object({
          label: z.string().trim().min(1).max(120).optional(),
          ttlMs: z.number().int().min(60_000).max(7 * 24 * 60 * 60 * 1000).default(24 * 60 * 60 * 1000),
          site: seekerSiteUpdateSchema.optional()
        }),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const { label, ttlMs, site } = args as {
          label?: string;
          ttlMs: number;
          site?: unknown;
        };
        return audited(audit(ctx, 'seeker_site_publish'), () => {
          const configSite = createSeekerSiteConfig(site ?? {});
          const created = runtime.seekerLinks.createSite(runtime.client.id, {
            ...(label ? { label } : {}),
            ttlMs,
            site: configSite
          });
          logSeekerSiteReady(runtime.logger, runtime.config, created.record);
          return {
            tool: 'seeker_site_publish',
            ...recordSummary(runtime.config, created.record),
            shareUrl: seekerShareUrl(runtime.config, created.record.token),
            editUrl: seekerEditUrl(runtime.config, created.record.token, created.editKey),
            instruction: 'Bagikan shareUrl. Simpan editUrl untuk mengubah tampilan; jangan dibagikan ke target.',
            timestamp: new Date().toISOString()
          };
        });
      }
    );
    registered.push('seeker_site_publish');

    server.registerTool(
      'seeker_site_update',
      {
        title: 'Update an editable seeker site',
        description: 'Updates header, nav, theme, or device-info settings for a seeker site owned by this client. Only fields provided are changed; the share URL stays the same.',
        inputSchema: z.object({
          token: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
          site: seekerSiteUpdateSchema
        }),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const { token, site } = args as { token: string; site: unknown };
        return audited(audit(ctx, 'seeker_site_update'), () => {
          const current = runtime.seekerLinks.getForClient(token, runtime.client.id);
          if (!current) {
            throw new SeekerLinkError('link_not_found', 'Seeker link not found for this client');
          }
          if (!current.site) {
            throw new SeekerLinkError('not_a_site', 'This link was created without an editable site');
          }
          const merged = mergeSeekerSiteConfig(current.site, site);
          const updated = runtime.seekerLinks.updateSiteForClient(token, runtime.client.id, merged);
          if (!updated) {
            throw new SeekerLinkError('link_not_found', 'Seeker link not found for this client');
          }
          logSeekerSiteReady(runtime.logger, runtime.config, updated.record);
          return {
            tool: 'seeker_site_update',
            ...recordSummary(runtime.config, updated.record),
            shareUrl: seekerShareUrl(runtime.config, token),
            editUrl: seekerEditUrl(runtime.config, token, updated.editKey),
            timestamp: new Date().toISOString()
          };
        });
      }
    );
    registered.push('seeker_site_update');

    server.registerTool(
      'seeker_link_list',
      {
        title: 'List seeker links and results',
        description: 'Lists every seeker link owned by this client with share/edit URLs, status, location, and device summary. Useful for printing a terminal recap after configuration.',
        inputSchema: z.object({}),
        _meta: { category: 'web', permission: 'web.inspect' }
      } as never,
      async (_args: Record<string, unknown>, ctx: ServerContext) => {
        return audited(audit(ctx, 'seeker_link_list'), () => {
          const records = runtime.seekerLinks.list(runtime.client.id);
          return {
            tool: 'seeker_link_list',
            count: records.length,
            links: records.map((record) => recordSummary(runtime.config, record)),
            clientId: runtime.client.id,
            timestamp: new Date().toISOString()
          };
        });
      }
    );
    registered.push('seeker_link_list');
  }

  return registered;
}
