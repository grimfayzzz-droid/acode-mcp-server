import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolServices } from '../core/services.js';
import { WebDiagnostics } from '../web/web-diagnostics.js';
import { audited } from './tool-helpers.js';

const urlArg = z.string().min(8).max(2048);
const hostArg = z.string().min(2).max(253);

/** Fifteen read-only web and infrastructure checks backed by real requests. */
export function registerWebDiagnosticsTools(server: McpServer, runtime: ToolServices): readonly string[] {
  if (!runtime.client.permissions.includes('web.diagnostics')) return [];
  const registered: string[] = [];
  const web = new WebDiagnostics(runtime.destination);

  const add = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodType,
    handler: (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>
  ): void => {
    server.registerTool(
      name,
      { title, description, inputSchema, _meta: { category: 'web', permission: 'web.diagnostics' } } as never,
      handler as never
    );
    registered.push(name);
  };

  const audit = (context: ServerContext, operation: string, target?: string) => ({
    client: runtime.client,
    audit: runtime.audit,
    context,
    operation,
    ...(target ? { target } : {})
  });

  add('website_check', 'Check website availability', 'Performs a real GET request to an authorized URL and reports HTTP status, duration, final URL, redirects, and response size.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'website_check', url), () => {
      web.assertTarget(url);
      return web.fetch(url);
    });
  });

  add('http_status', 'Check HTTP status', 'Returns the HTTP status code, status text, and duration for one authorized URL.', z.object({ url: urlArg, method: z.enum(['GET', 'HEAD', 'OPTIONS']).default('GET') }), async (args, ctx) => {
    const { url, method } = args as { url: string; method: 'GET' | 'HEAD' | 'OPTIONS' };
    return audited(audit(ctx, 'http_status', url), async () => {
      web.assertTarget(url);
      const observation = await web.requestOnce(url, method);
      return {
        url: observation.url,
        status: observation.status,
        statusText: observation.statusText,
        durationMs: observation.durationMs
      };
    });
  });

  add('dns_lookup', 'DNS lookup', 'Resolves A, AAAA, MX, NS, and TXT records for an authorized host. Private addresses are filtered.', z.object({ host: hostArg }), async (args, ctx) => {
    const { host } = args as { host: string };
    return audited(audit(ctx, 'dns_lookup', host), () => web.dns(host));
  });

  add('ssl_certificate', 'Inspect TLS certificate', 'Connects with TLS to an authorized host and reports the actual peer certificate and trust status.', z.object({ host: hostArg }), async (args, ctx) => {
    const { host } = args as { host: string };
    return audited(audit(ctx, 'ssl_certificate', host), () => web.tls(host));
  });

  add('http_headers', 'Inspect HTTP headers', 'Returns response headers from one real request to an authorized URL.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'http_headers', url), async () => {
      web.assertTarget(url);
      const observation = await web.requestOnce(url, 'HEAD');
      return { url: observation.url, status: observation.status, headers: observation.headers };
    });
  });

  add('redirect_analyze', 'Analyze redirects', 'Follows redirects manually and reports every hop, validating each destination against the security policy.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'redirect_analyze', url), async () => {
      web.assertTarget(url);
      const result = await web.fetch(url);
      return { initialUrl: url, finalUrl: result.finalUrl, hops: result.redirects, status: result.observation.status };
    });
  });

  add('response_time', 'Measure response time', 'Performs up to five real requests and reports measured durations and status codes.', z.object({ url: urlArg, samples: z.number().int().min(1).max(5).default(3) }), async (args, ctx) => {
    const { url, samples } = args as { url: string; samples: number };
    return audited(audit(ctx, 'response_time', url), async () => {
      web.assertTarget(url);
      const measurements = [];
      for (let index = 0; index < samples; index += 1) {
        const observation = await web.requestOnce(url, 'GET');
        measurements.push({ sample: index + 1, status: observation.status, durationMs: observation.durationMs });
      }
      const values = measurements.map((entry) => entry.durationMs);
      return {
        url,
        measurements,
        minMs: Math.min(...values),
        maxMs: Math.max(...values),
        averageMs: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)
      };
    });
  });

  add('website_metadata', 'Inspect website metadata', 'Extracts title, description, and common meta tags from a real HTML response.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'website_metadata', url), async () => {
      web.assertTarget(url);
      const result = await web.fetch(url);
      const body = result.observation.body;
      const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1]?.trim() ?? null;
      const metaPattern = /<meta\s+[^>]*?(?:name|property)\s*=\s*["']([^"']+)["'][^>]*?content\s*=\s*["']([^"']*)["'][^>]*>/gi;
      const meta: Record<string, string> = {};
      for (const match of body.matchAll(metaPattern)) {
        const key = match[1]?.toLowerCase();
        if (key && !(key in meta)) meta[key] = (match[2] ?? '').slice(0, 500);
      }
      return { url: result.finalUrl, status: result.observation.status, title, meta, truncated: result.observation.truncated };
    });
  });

  add('robots_txt', 'Inspect robots.txt', 'Fetches and returns a bounded robots.txt body from an authorized host. No crawling is performed.', z.object({ url: z.string().min(2).max(2048) }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'robots_txt', url), async () => {
      const base = new URL(web.assertTarget(url).toString());
      const robotsUrl = new URL('/robots.txt', base).toString();
      web.assertTarget(robotsUrl);
      const observation = await web.requestOnce(robotsUrl, 'GET');
      return { url: robotsUrl, status: observation.status, content: observation.body.slice(0, 32000), truncated: observation.truncated };
    });
  });

  add('sitemap_inspect', 'Inspect sitemap.xml', 'Fetches /sitemap.xml and counts declared URLs without crawling them.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'sitemap_inspect', url), async () => {
      const base = new URL(web.assertTarget(url).toString());
      const sitemapUrl = new URL('/sitemap.xml', base).toString();
      web.assertTarget(sitemapUrl);
      const observation = await web.requestOnce(sitemapUrl, 'GET');
      const locs = Array.from(observation.body.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi), (match) => match[1] ?? '');
      return {
        url: sitemapUrl,
        status: observation.status,
        urlCount: locs.length,
        sampleUrls: locs.slice(0, 20),
        truncated: observation.truncated
      };
    });
  });

  add('domain_info', 'Domain information', 'Returns actual DNS records and resolved public addresses for an authorized host.', z.object({ host: hostArg }), async (args, ctx) => {
    const { host } = args as { host: string };
    return audited(audit(ctx, 'domain_info', host), async () => {
      const records = await web.dns(host);
      let resolved: readonly string[] = [];
      try {
        resolved = await web.resolveIps(host);
      } catch {
        resolved = [];
      }
      return { ...records, resolvedPublicIps: resolved, note: 'DNS data only; no registry/WHOIS lookup is performed.' };
    });
  });

  add('api_health', 'API endpoint health check', 'Requests an authorized API endpoint and reports status, latency, and whether the body is valid JSON.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'api_health', url), async () => {
      web.assertTarget(url);
      const result = await web.fetch(url);
      let validJson = false;
      try {
        JSON.parse(result.observation.body);
        validJson = true;
      } catch {
        validJson = false;
      }
      return {
        url: result.finalUrl,
        status: result.observation.status,
        durationMs: result.observation.durationMs,
        validJson,
        contentType: result.observation.headers['content-type'] ?? null
      };
    });
  });

  add('api_request', 'REST API request tester', 'Sends one request with an allowlisted set of safe headers and bounded body to an authorized endpoint. Authentication headers are rejected.', z.object({
    url: urlArg,
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).default('GET'),
    headers: z.record(z.string(), z.string().max(500)).default({}),
    body: z.string().max(65536).optional()
  }), async (args, ctx) => {
    const { url, method, headers, body } = args as { url: string; method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'; headers: Record<string, string>; body?: string };
    return audited(audit(ctx, 'api_request', url), async () => {
      web.assertTarget(url);
      const observation = await web.requestOnce(url, method, headers, body);
      return {
        url: observation.url,
        status: observation.status,
        durationMs: observation.durationMs,
        headers: observation.headers,
        body: observation.body.slice(0, 16000),
        truncated: observation.truncated
      };
    });
  });

  add('json_validate', 'Validate JSON response', 'Fetches an authorized URL and validates its response as JSON, reporting parse errors when present.', z.object({ url: urlArg }), async (args, ctx) => {
    const { url } = args as { url: string };
    return audited(audit(ctx, 'json_validate', url), async () => {
      web.assertTarget(url);
      const observation = await web.requestOnce(url, 'GET');
      try {
        const value = JSON.parse(observation.body) as unknown;
        return {
          url,
          status: observation.status,
          valid: true,
          rootType: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
          topLevelKeys: value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 50) : []
        };
      } catch (error) {
        return { url, status: observation.status, valid: false, error: error instanceof Error ? error.message.slice(0, 200) : 'Invalid JSON' };
      }
    });
  });

  add('web_connectivity', 'Web connectivity diagnostics', 'Performs DNS resolution and a TCP connection attempt to an authorized host and port.', z.object({
    host: hostArg,
    port: z.number().int().min(1).max(65535).default(443)
  }), async (args, ctx) => {
    const { host, port } = args as { host: string; port: number };
    return audited(audit(ctx, 'web_connectivity', host), async () => {
      let resolved: readonly string[] = [];
      let resolutionError: string | undefined;
      try {
        resolved = await web.resolveIps(host);
      } catch (error) {
        resolutionError = error instanceof Error ? error.message.slice(0, 200) : 'DNS resolution failed';
      }
      const tcp = resolved.length > 0 ? await web.tcpConnect(host, port) : null;
      return { host, port, resolvedPublicIps: resolved, ...(resolutionError ? { resolutionError } : {}), tcp };
    });
  });

  return registered;
}
