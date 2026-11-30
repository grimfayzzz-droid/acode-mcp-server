import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Permission, RunningMcpServer } from '../src/types/index.js';
import { DestinationError, DestinationPolicy, isForbiddenHostname, isPrivateAddress } from '../src/web/destination.js';
import { WebDiagnostics, WebDiagnosticsError } from '../src/web/web-diagnostics.js';
import {
  bootServer,
  callTool,
  createWorkspaceFixture,
  deleteSession,
  initializeSession,
  listTools,
  sendInitialized,
  type TestClientSpec,
  type WorkspaceFixture
} from './support.js';

const DIAGNOSTICS_TOKEN = 'diagnostics-token-0123456789abcdef0123456789abcdef0123456789';
const PLAIN_TOKEN = 'diagnostics-plain-token-fedcba9876543210fedcba9876543210fedcba';

const DIAGNOSTIC_TOOL_NAMES = [
  'website_check',
  'http_status',
  'dns_lookup',
  'ssl_certificate',
  'http_headers',
  'redirect_analyze',
  'response_time',
  'website_metadata',
  'robots_txt',
  'sitemap_inspect',
  'domain_info',
  'api_health',
  'api_request',
  'json_validate',
  'web_connectivity'
] as const;

function startTargetServer(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    if (url.pathname === '/unsafe-redirect') {
      res.writeHead(302, { location: 'https://evil.example/' });
      res.end();
      return;
    }
    if (url.pathname === '/final') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-probe': 'final' });
      res.end('<html><head><title>Final Page</title><meta name="description" content="probe"></head><body>ok</body></html>');
      return;
    }
    if (url.pathname === '/data.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, values: [1, 2, 3] }));
      return;
    }
    if (url.pathname === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (url.pathname === '/sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end('<urlset><url><loc>http://127.0.0.1/final</loc></url></urlset>');
      return;
    }
    if (url.pathname === '/echo' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, body }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'x-probe': 'root' });
    res.end('<html><title>Home</title></html>');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> {
  const result = response.body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return JSON.parse(text ?? '{}') as Record<string, unknown>;
}

describe('Destination policy', () => {
  it('classifies private and reserved addresses conservatively', () => {
    for (const address of ['10.0.0.1', '127.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '2001:db8::1']) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false);
    expect(isForbiddenHostname('localhost')).toBe(true);
    expect(isForbiddenHostname('metadata.google.internal')).toBe(true);
    expect(isForbiddenHostname('example.com')).toBe(false);
  });

  it('allows only configured public hosts plus the fixed OSV service', () => {
    const policy = new DestinationPolicy({ allowedHosts: ['example.com'], webTargets: [{ id: 'x', baseUrl: 'https://api.example.org', allowedHosts: ['cdn.example.net'], allowPrivateNetwork: false, maxRequestsPerMinute: 1, exposurePaths: [] }] });
    expect(policy.assertUrl('https://example.com/a').host).toBe('example.com');
    expect(policy.assertUrl('https://api.example.org/').host).toBe('api.example.org');
    expect(policy.assertUrl('https://cdn.example.net/').host).toBe('cdn.example.net');
    expect(policy.assertUrl('https://api.osv.dev/v1/query').host).toBe('api.osv.dev');
    expect(policy.authorizedHosts).toEqual(['api.example.org', 'cdn.example.net', 'example.com']);

    expect(() => policy.assertUrl('https://evil.example/')).toThrow(DestinationError);
    expect(() => policy.assertUrl('file:///etc/passwd')).toThrow(/http and https/);
    expect(() => policy.assertUrl('https://user:pass@example.com/')).toThrow(/Credentials in URLs/);
    expect(() => policy.assertUrl('not-a-url')).toThrow(/valid absolute URL/);
    expect(policy.redirectLimit).toBe(3);
    expect(new DestinationPolicy({ maxRedirects: 99 }).redirectLimit).toBe(5);
  });

  it('rejects DNS answers that resolve to private addresses', async () => {
    const policy = new DestinationPolicy();
    const result = await new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>((resolve) => {
      policy.lookup('localhost', {}, (error, address) => resolve({ error, address }));
    });
    expect(result.error).toBeInstanceOf(Error);
    expect(String(result.error?.message)).toMatch(/private or reserved/);
  });
});

describe('WebDiagnostics primitives', () => {
  let targetServer: Server;
  let baseUrl: string;
  let web: WebDiagnostics;

  beforeAll(async () => {
    targetServer = await startTargetServer();
    const address = targetServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    web = new WebDiagnostics(new DestinationPolicy({ allowPrivateNetwork: true }));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });

  it('performs a real HTTP request with bounded body and headers', async () => {
    const observation = await web.requestOnce(`${baseUrl}/`, 'GET');
    expect(observation.status).toBe(200);
    expect(observation.body).toContain('Home');
    expect(observation.headers['x-probe']).toBe('root');
    expect(observation.durationMs).toBeGreaterThanOrEqual(0);
    expect(observation.truncated).toBe(false);
  });

  it('follows redirects only after validating each hop', async () => {
    const result = await web.fetch(`${baseUrl}/redirect`);
    expect(result.redirects).toHaveLength(1);
    expect(result.finalUrl).toBe(`${baseUrl}/final`);
    expect(result.observation.headers['x-probe']).toBe('final');
    await expect(web.fetch(`${baseUrl}/unsafe-redirect`)).rejects.toMatchObject({ code: 'host_not_allowed' });
  });

  it('rejects unsafe headers and oversized bodies before contacting the target', async () => {
    await expect(web.requestOnce(`${baseUrl}/echo`, 'POST', { authorization: 'Bearer secret' }, 'x')).rejects.toMatchObject({
      code: 'header_not_allowed'
    });
    await expect(web.requestOnce(`${baseUrl}/echo`, 'POST', {}, 'x'.repeat(65 * 1024))).rejects.toMatchObject({
      code: 'body_too_large'
    });

    const posted = await web.requestOnce(`${baseUrl}/echo`, 'POST', { 'content-type': 'application/json' }, '{"hello":true}');
    expect(JSON.parse(posted.body)).toEqual({ method: 'POST', body: '{"hello":true}' });
  });

  it('checks TCP connectivity to an authorized host without arbitrary host input', async () => {
    const port = (targetServer.address() as AddressInfo).port;
    const result = await web.tcpConnect('127.0.0.1', port);
    expect(result).toMatchObject({ host: '127.0.0.1', port, connected: true });
    await expect(web.tcpConnect('evil.example', 443)).rejects.toBeInstanceOf(WebDiagnosticsError);
  });
});

describe('Web diagnostics MCP tools', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let diagnosticsSession: string;
  let plainSession: string;

  beforeAll(async () => {
    const clients: readonly TestClientSpec[] = [
      {
        id: 'diag-client',
        token: DIAGNOSTICS_TOKEN,
        permissions: ['filesystem.read', 'web.diagnostics' as Permission],
        workspaces: []
      },
      { id: 'diag-plain', token: PLAIN_TOKEN, permissions: ['filesystem.read'], workspaces: [] }
    ];
    fixture = createWorkspaceFixture(clients);
    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });

    const diagInit = await initializeSession(running, DIAGNOSTICS_TOKEN);
    diagnosticsSession = diagInit.sessionId!;
    await sendInitialized(running, DIAGNOSTICS_TOKEN, diagnosticsSession);

    const plainInit = await initializeSession(running, PLAIN_TOKEN);
    plainSession = plainInit.sessionId!;
    await sendInitialized(running, PLAIN_TOKEN, plainSession);
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, DIAGNOSTICS_TOKEN, diagnosticsSession).catch(() => undefined);
      await deleteSession(running, PLAIN_TOKEN, plainSession).catch(() => undefined);
      await running.shutdown('test_cleanup');
    }
    fixture?.cleanup();
  });

  it('registers exactly the 15 read-only diagnostics tools for authorized clients', async () => {
    const names = (await listTools(running, DIAGNOSTICS_TOKEN, diagnosticsSession)).map((tool) => tool.name);
    for (const name of DIAGNOSTIC_TOOL_NAMES) expect(names).toContain(name);

    const plainNames = (await listTools(running, PLAIN_TOKEN, plainSession)).map((tool) => tool.name);
    expect(plainNames.some((name) => (DIAGNOSTIC_TOOL_NAMES as readonly string[]).includes(name))).toBe(false);
  });

  it('denies undeclared destinations before making a network request', async () => {
    const probe = toolData(await callTool(running, DIAGNOSTICS_TOKEN, diagnosticsSession, 'website_check', {
      url: 'https://evil.example/'
    }));
    expect(probe.error).toBe('host_not_allowed');

    const dns = toolData(await callTool(running, DIAGNOSTICS_TOKEN, diagnosticsSession, 'dns_lookup', {
      host: 'evil.example'
    }));
    expect(dns.error).toBe('host_not_allowed');

    const api = toolData(await callTool(running, DIAGNOSTICS_TOKEN, diagnosticsSession, 'api_request', {
      url: 'https://evil.example/',
      method: 'POST',
      headers: { authorization: 'Bearer secret' }
    }));
    expect(api.error).toBe('host_not_allowed');
  });
});
