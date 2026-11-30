import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Permission, RunningMcpServer } from '../src/types/index.js';
import { isPrivateIpAddress } from '../src/web/security-client.js';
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

const WEB_TOKEN = 'web-token-0123456789abcdef0123456789abcdef0123456789abcdef';
const READONLY_TOKEN = 'readonly-token-fedcba9876543210fedcba9876543210fedcba9876543210';
const SESSION_ONLY_TOKEN = 'session-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const WEB_PERMISSIONS: readonly Permission[] = [
  'filesystem.read',
  'filesystem.search',
  'project.inspect',
  'web.inspect',
  'web.session',
  'web.register'
];

const SESSION_ONLY_PERMISSIONS: readonly Permission[] = [
  'filesystem.read',
  'filesystem.search',
  'project.inspect',
  'web.inspect',
  'web.session'
];

const LOGIN_USER = 'security-tester';
const LOGIN_PASSWORD = 'correct-horse-battery-staple';
const SESSION_COOKIE_VALUE = 'session-value-do-not-leak';
const CSRF_USER = 'csrf-tester';
const CSRF_PASSWORD = 'csrf-test-password';
const CSRF_TOKEN_VALUE = 'csrf-token-fixed-for-test';
const CSRF_SESSION_COOKIE = 'csrf-session-value';
const CSRF_AUTH_COOKIE = 'csrf-auth-value';
const TOKEN_USER = 'token-user@example.com';
const TOKEN_PASSWORD = 'token-user-password';
const BEARER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.bearer-value-do-not-leak.signature';
const PROVIDED_PASSWORD = 'ProvidedPass123!';
const PROFILE_PASSWORD = 'ProfilePass123!';

function startTargetServer(): Promise<Server> {
  const registeredAccounts = new Map<string, string>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/csrf-login') {
      if (req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': `csrf_sid=${CSRF_SESSION_COOKIE}; Path=/`
        });
        res.end(
          `<form method="post"><input type="hidden" name="_csrf" value="${CSRF_TOKEN_VALUE}">` +
            '<input name="role" value="SISWA"></form>'
        );
        return;
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const cookie = req.headers.cookie ?? '';
          const valid =
            params.get('username') === CSRF_USER &&
            params.get('password') === CSRF_PASSWORD &&
            params.get('_csrf') === CSRF_TOKEN_VALUE &&
            params.get('role') === 'SISWA' &&
            cookie.includes(`csrf_sid=${CSRF_SESSION_COOKIE}`);
          if (valid) {
            res.writeHead(302, {
              location: '/csrf-dashboard',
              'set-cookie': `csrf_auth=${CSRF_AUTH_COOKIE}; HttpOnly; Path=/`
            });
            res.end();
            return;
          }
          res.writeHead(419, { 'content-type': 'text/html' });
          res.end('<h1>CSRF mismatch</h1>');
        });
        return;
      }
    }

    if (url.pathname === '/csrf-dashboard') {
      const cookie = req.headers.cookie ?? '';
      if (!cookie.includes(`csrf_auth=${CSRF_AUTH_COOKIE}`)) {
        res.writeHead(401, { 'content-type': 'text/html' });
        res.end('<h1>Unauthorized</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><title>Dashboard Siswa</title><body>Dashboard Siswa</body></html>');
      return;
    }

    if (url.pathname === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (
          params.get('username') === LOGIN_USER &&
          params.get('password') === LOGIN_PASSWORD
        ) {
          res.writeHead(302, {
            location: '/dashboard',
            'set-cookie': `sid=${SESSION_COOKIE_VALUE}; HttpOnly; SameSite=Lax; Path=/`
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'content-type': 'text/html' });
        res.end('<h1>Invalid credentials</h1>');
      });
      return;
    }

    if (url.pathname === '/dashboard') {
      const cookie = req.headers.cookie ?? '';
      if (!cookie.includes(`sid=${SESSION_COOKIE_VALUE}`)) {
        res.writeHead(401, { 'content-type': 'text/html' });
        res.end('<h1>Unauthorized</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><title>Dashboard</title><body>Dashboard area</body></html>');
      return;
    }

    if (url.pathname === '/api/register' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(body) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const email = typeof parsed.email === 'string' ? parsed.email : '';
        const password = typeof parsed.password === 'string' ? parsed.password : '';
        const displayName = typeof parsed.displayName === 'string' ? parsed.displayName : undefined;

        if (!email.includes('@') || password.length < 8) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'VALIDATION_ERROR' } }));
          return;
        }
        if (registeredAccounts.has(email)) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'EMAIL_TAKEN' } }));
          return;
        }

        registeredAccounts.set(email, password);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: { token: BEARER_TOKEN, user: { email, displayName } }
          })
        );
      });
      return;
    }

    if (url.pathname === '/api/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(body) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const email = typeof parsed.email === 'string' ? parsed.email : '';
        const password = typeof parsed.password === 'string' ? parsed.password : '';
        const knownUser = email === TOKEN_USER && password === TOKEN_PASSWORD;
        const registeredUser = registeredAccounts.get(email) === password;
        if (knownUser || registeredUser) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: true, data: { accessToken: BEARER_TOKEN } }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'INVALID_CREDENTIALS' }));
      });
      return;
    }

    if (url.pathname === '/api/me') {
      if (req.headers.authorization !== `Bearer ${BEARER_TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ user: 'token-user', area: 'member' }));
      return;
    }

    if (url.pathname === '/.env') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('SECRET_KEY=should-not-be-returned');
      return;
    }

    if (url.pathname === '/.env.local') {
      res.writeHead(308, { location: '/.env' });
      res.end();
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'x-powered-by': 'TestStack',
        'set-cookie': 'theme=dark; Path=/'
      });
      res.end('<html><title>Home</title><body>Home page</body></html>');
      return;
    }

    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<h1>Not found</h1>');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

interface ToolCallOutcome {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
}

function readToolResult(response: { body: Record<string, unknown> }): ToolCallOutcome {
  const result = response.body.result as
    | { content?: Array<{ type: string; text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text ?? '{}';
  return {
    isError: result?.isError === true,
    data: JSON.parse(text) as Record<string, unknown>
  };
}

describe('Web security assessment tools', () => {
  let targetServer: Server;
  let targetBaseUrl: string;
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer | null = null;
  let webTargetsFile: string;
  let accountsFile: string;
  let webSessionId: string;
  let readonlySessionId: string;
  let sessionOnlyId: string;

  beforeAll(async () => {
    targetServer = await startTargetServer();
    const address = targetServer.address() as AddressInfo;
    targetBaseUrl = `http://127.0.0.1:${address.port}`;

    const clients: TestClientSpec[] = [
      { id: 'web-client', token: WEB_TOKEN, permissions: WEB_PERMISSIONS },
      { id: 'session-client', token: SESSION_ONLY_TOKEN, permissions: SESSION_ONLY_PERMISSIONS },
      { id: 'readonly-client', token: READONLY_TOKEN }
    ];
    fixture = createWorkspaceFixture(clients);

    const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-webtargets-test-'));
    webTargetsFile = join(dir, 'targets.json');
    accountsFile = join(dir, 'accounts.json');
    writeFileSync(
      webTargetsFile,
      JSON.stringify({
        version: 1,
        targets: [
          {
            id: 'local',
            name: 'Local test site',
            baseUrl: targetBaseUrl,
            allowPrivateNetwork: true,
            maxRequestsPerMinute: 60,
            exposurePaths: ['/.env', '/.env.local', '/missing-page'],
            login: {
              path: '/login',
              contentType: 'application/x-www-form-urlencoded',
              usernameField: 'username',
              passwordField: 'password',
              successStatuses: [200]
            },
            credentials: { username: LOGIN_USER, password: LOGIN_PASSWORD }
          },
          {
            id: 'csrf-site',
            name: 'CSRF form site',
            baseUrl: targetBaseUrl,
            allowPrivateNetwork: true,
            maxRequestsPerMinute: 60,
            exposurePaths: [],
            login: {
              path: '/csrf-login',
              contentType: 'application/x-www-form-urlencoded',
              usernameField: 'username',
              passwordField: 'password',
              extraFields: { role: 'SISWA' },
              successStatuses: [200],
              csrf: {
                tokenField: '_csrf',
                sourcePath: '/csrf-login',
                postField: '_csrf'
              }
            },
            credentials: { username: CSRF_USER, password: CSRF_PASSWORD }
          },
          {
            id: 'blocked-private',
            baseUrl: 'http://127.0.0.1:9',
            allowPrivateNetwork: false
          },
          {
            id: 'token-site',
            name: 'JSON token site',
            baseUrl: targetBaseUrl,
            allowPrivateNetwork: true,
            maxRequestsPerMinute: 60,
            exposurePaths: [],
            login: {
              path: '/api/login',
              contentType: 'application/json',
              usernameField: 'email',
              passwordField: 'password',
              successStatuses: [200]
            },
            credentials: { username: TOKEN_USER, password: TOKEN_PASSWORD },
            registration: {
              path: '/api/register',
              contentType: 'application/json',
              usernameField: 'email',
              passwordField: 'password',
              displayNameField: 'displayName',
              successStatuses: [200, 201],
              tokenJsonPath: 'data.token',
              emailDomain: 'example.test',
              emailPrefix: 'audit',
              allowProvidedCredentials: true,
              autoLogin: true,
              maxAccountsPerDay: 8,
              maxAttemptsPerHour: 10,
              profiles: [
                {
                  id: 'profile-one',
                  username: 'profile-one@example.test',
                  password: PROFILE_PASSWORD,
                  displayName: 'Profile One'
                }
              ]
            }
          }
        ]
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    running = await bootServer({
      workspaceRoots: [{ id: 'default', path: fixture.alpha }],
      clientsFile: fixture.clientsFile,
      webTargetsFile,
      accountsFile
    });

    const webInit = await initializeSession(running, WEB_TOKEN);
    webSessionId = webInit.sessionId!;
    await sendInitialized(running, WEB_TOKEN, webSessionId);

    const sessionOnlyInit = await initializeSession(running, SESSION_ONLY_TOKEN);
    sessionOnlyId = sessionOnlyInit.sessionId!;
    await sendInitialized(running, SESSION_ONLY_TOKEN, sessionOnlyId);

    const readonlyInit = await initializeSession(running, READONLY_TOKEN);
    readonlySessionId = readonlyInit.sessionId!;
    await sendInitialized(running, READONLY_TOKEN, readonlySessionId);
  });

  afterEach(async () => {
    if (running) {
      await callTool(running, WEB_TOKEN, webSessionId, 'web_logout', { target: 'local' }, 99).catch(() => undefined);
      await callTool(running, WEB_TOKEN, webSessionId, 'web_logout', { target: 'token-site' }, 99).catch(
        () => undefined
      );
    }
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, WEB_TOKEN, webSessionId);
      await deleteSession(running, SESSION_ONLY_TOKEN, sessionOnlyId);
      await deleteSession(running, READONLY_TOKEN, readonlySessionId);
      await running.shutdown('test_cleanup');
    }
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    fixture.cleanup();
  });

  it('classifies private IPs without mistaking hostnames for private addresses', () => {
    expect(isPrivateIpAddress('127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('10.1.2.3')).toBe(true);
    expect(isPrivateIpAddress('172.16.5.4')).toBe(true);
    expect(isPrivateIpAddress('216.198.79.1')).toBe(false);
    expect(isPrivateIpAddress('ronajiwa.my.id')).toBe(false);
    expect(isPrivateIpAddress('::1')).toBe(true);
    expect(isPrivateIpAddress('2001:db8::1')).toBe(false);
  });

  it('exposes web tools only to clients with web permissions', async () => {
    const webTools = (await listTools(running!, WEB_TOKEN, webSessionId)).map((tool) => tool.name);
    for (const expected of [
      'web_targets',
      'web_probe',
      'web_security_headers',
      'web_check_exposure',
      'web_login',
      'web_fetch',
      'web_logout',
      'web_register',
      'web_accounts'
    ]) {
      expect(webTools).toContain(expected);
    }

    const sessionOnlyTools = (await listTools(running!, SESSION_ONLY_TOKEN, sessionOnlyId)).map(
      (tool) => tool.name
    );
    expect(sessionOnlyTools).toContain('web_login');
    expect(sessionOnlyTools).not.toContain('web_register');
    expect(sessionOnlyTools).not.toContain('web_accounts');

    const readonlyTools = (await listTools(running!, READONLY_TOKEN, readonlySessionId)).map(
      (tool) => tool.name
    );
    expect(readonlyTools.some((name) => name.startsWith('web_'))).toBe(false);
  });

  it('lists targets without leaking credentials or cookie values', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_targets', {})
    );
    expect(outcome.isError).toBe(false);
    const targets = outcome.data.targets as Array<Record<string, unknown>>;
    const local = targets.find((target) => target.id === 'local');
    expect(local).toMatchObject({ host: '127.0.0.1', loginEnabled: true, authenticated: false });
    const serialized = JSON.stringify(outcome.data);
    expect(serialized).not.toContain(LOGIN_PASSWORD);
    expect(serialized).not.toContain(SESSION_COOKIE_VALUE);
  });

  it('probes a page and returns headers with a bounded preview', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_probe', { target: 'local', path: '/' })
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.data.status).toBe(200);
    expect(outcome.data.preview).toContain('Home page');
    const headers = outcome.data.headers as Record<string, string>;
    expect(headers['content-security-policy']).toContain('frame-ancestors');
  });

  it('produces a non-destructive security report with findings and score', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_security_headers', {
        target: 'local',
        path: '/'
      })
    );
    expect(outcome.isError).toBe(false);
    const findings = outcome.data.findings as Array<Record<string, unknown>>;
    expect(findings.some((finding) => finding.id === 'https' && finding.status === 'fail')).toBe(true);
    expect(findings.some((finding) => finding.id === 'x-content-type-options' && finding.status === 'pass')).toBe(
      true
    );
    expect(outcome.data.tls).toMatchObject({ checked: false, reason: 'Target is not served over HTTPS' });
    expect(typeof outcome.data.score).toBe('number');
    expect(['A', 'B', 'C', 'D', 'E']).toContain(outcome.data.grade);
  });

  it('requires login before authenticated fetches', async () => {
    const denied = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'local',
        path: '/dashboard'
      })
    );
    expect(denied.isError).toBe(true);
    expect(denied.data.error).toBe('not_authenticated');
  });

  it('logs in with configured credentials, then fetches an authenticated page', async () => {
    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', { target: 'local' })
    );
    expect(login.isError).toBe(false);
    expect(login.data.success).toBe(true);
    expect(login.data.sessionSaved).toBe(true);
    expect(JSON.stringify(login.data)).not.toContain(SESSION_COOKIE_VALUE);

    const dashboard = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'local',
        path: '/dashboard'
      })
    );
    expect(dashboard.isError).toBe(false);
    expect(dashboard.data.status).toBe(200);
    expect(dashboard.data.preview).toContain('Dashboard area');
    expect(JSON.stringify(dashboard.data)).not.toContain(SESSION_COOKIE_VALUE);
  });

  it('performs a CSRF handshake before a form login and reuses the session', async () => {
    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', { target: 'csrf-site' }, 610)
    );
    expect(login.isError).toBe(false);
    expect(login.data).toMatchObject({ success: true, sessionSaved: true, authMode: 'cookie' });
    expect(login.data.cookieNames).toContain('csrf_auth');
    expect(JSON.stringify(login.data)).not.toContain(CSRF_TOKEN_VALUE);
    expect(JSON.stringify(login.data)).not.toContain(CSRF_AUTH_COOKIE);

    const dashboard = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'csrf-site',
        path: '/csrf-dashboard'
      }, 611)
    );
    expect(dashboard.isError).toBe(false);
    expect(dashboard.data.status).toBe(200);
    expect(dashboard.data.preview).toContain('Dashboard Siswa');
  });

  it('captures a JSON bearer token and uses it for authenticated fetches', async () => {
    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', { target: 'token-site' })
    );
    expect(login.isError).toBe(false);
    expect(login.data).toMatchObject({
      success: true,
      authMode: 'bearer',
      bearerTokenSaved: true,
      sessionSaved: true
    });
    expect(JSON.stringify(login.data)).not.toContain(BEARER_TOKEN);

    const me = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'token-site',
        path: '/api/me'
      })
    );
    expect(me.isError).toBe(false);
    expect(me.data.status).toBe(200);
    expect(me.data.preview).toContain('token-user');
    expect(JSON.stringify(me.data)).not.toContain(BEARER_TOKEN);

    const targets = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_targets', {})
    );
    const tokenTarget = (targets.data.targets as Array<Record<string, unknown>>).find(
      (target) => target.id === 'token-site'
    );
    expect(tokenTarget).toMatchObject({ authenticated: true, tokenBased: true });
    expect(JSON.stringify(targets.data)).not.toContain(BEARER_TOKEN);
  });

  it('clears a bearer session on logout', async () => {
    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', { target: 'token-site' })
    );
    expect(login.data.success).toBe(true);

    const logout = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_logout', { target: 'token-site' })
    );
    expect(logout.data.cleared).toBe(true);

    const afterLogout = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'token-site',
        path: '/api/me'
      })
    );
    expect(afterLogout.data.error).toBe('not_authenticated');
  });

  it('reports configured exposure paths without returning their bodies', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_check_exposure', { target: 'local' })
    );
    expect(outcome.isError).toBe(false);
    const results = outcome.data.results as Array<Record<string, unknown>>;
    const exposed = results.find((result) => result.path === '/.env');
    const redirected = results.find((result) => result.path === '/.env.local');
    const missing = results.find((result) => result.path === '/missing-page');
    expect(exposed).toMatchObject({ status: 200, exposed: true });
    expect(redirected).toMatchObject({ status: 200, exposed: true });
    expect(
      (redirected?.redirects as string[] | undefined)?.some((url) => url.endsWith('/.env'))
    ).toBe(true);
    expect(missing).toMatchObject({ status: 404, exposed: false });
    expect(JSON.stringify(outcome.data)).not.toContain('SECRET_KEY');
  });

  it('blocks private destinations unless the target opts in', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_probe', {
        target: 'blocked-private',
        path: '/'
      })
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.data.error).toBe('private_network_blocked');
  });

  it('rejects unknown targets and paths that are not relative', async () => {
    const unknown = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_probe', { target: 'nope', path: '/' })
    );
    expect(unknown.data.error).toBe('target_not_found');

    const absolute = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_probe', {
        target: 'local',
        path: 'https://example.com/'
      })
    );
    expect(absolute.data.error).toBe('invalid_path');
  });

  it('clears the stored session on logout', async () => {
    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', { target: 'local' })
    );
    expect(login.data.success).toBe(true);

    const logout = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_logout', { target: 'local' })
    );
    expect(logout.data.cleared).toBe(true);

    const afterLogout = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'local',
        path: '/dashboard'
      })
    );
    expect(afterLogout.isError).toBe(true);
    expect(afterLogout.data.error).toBe('not_authenticated');
  });

  it('rejects registration when the target has no registration configuration', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', { target: 'local' })
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.data.error).toBe('registration_not_configured');
  });

  it('does not expose registration tools to a client without web.register', async () => {
    const response = await callTool(
      running!,
      SESSION_ONLY_TOKEN,
      sessionOnlyId,
      'web_register',
      { target: 'token-site' }
    );
    expect(response.body.result).toBeUndefined();
    expect(response.body.error).toBeDefined();
  });

  it('creates a generated account, saves it with 0600, and never returns the password', async () => {
    const outcome = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site'
      })
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.data).toMatchObject({
      success: true,
      credentialsSaved: true,
      accountSource: 'generated',
      authMode: 'bearer',
      bearerTokenSaved: true,
      target: 'token-site'
    });
    const accountId = outcome.data.accountId as string;
    expect(accountId).toBeTruthy();
    expect(outcome.data.username).toMatch(/^audit\+[a-z0-9]+@example\.test$/);
    expect(JSON.stringify(outcome.data)).not.toContain('"password"');
    expect(JSON.stringify(outcome.data)).not.toContain(BEARER_TOKEN);

    const mode = statSync(accountsFile).mode & 0o777;
    expect(mode).toBe(0o600);

    const stored = JSON.parse(readFileSync(accountsFile, 'utf8')) as {
      accounts: Array<Record<string, unknown>>;
    };
    const saved = stored.accounts.find((account) => account.id === accountId);
    expect(saved).toBeDefined();
    expect(saved?.password).toEqual(expect.any(String));
    expect(JSON.stringify(outcome.data)).not.toContain(saved?.password as string);
  });

  it('registers a user-provided account and can log in with the stored account id', async () => {
    const username = `provided-${Date.now().toString(36)}@example.test`;
    const registered = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        username,
        password: PROVIDED_PASSWORD,
        displayName: 'Provided Account'
      })
    );
    expect(registered.isError).toBe(false);
    expect(registered.data).toMatchObject({
      success: true,
      accountSource: 'provided',
      username,
      displayName: 'Provided Account'
    });
    expect(JSON.stringify(registered.data)).not.toContain(PROVIDED_PASSWORD);

    await callTool(running!, WEB_TOKEN, webSessionId, 'web_logout', { target: 'token-site' });

    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', {
        target: 'token-site',
        account: registered.data.accountId
      })
    );
    expect(login.isError).toBe(false);
    expect(login.data).toMatchObject({
      success: true,
      authMode: 'bearer',
      accountId: registered.data.accountId
    });
    expect(JSON.stringify(login.data)).not.toContain(PROVIDED_PASSWORD);
    expect(JSON.stringify(login.data)).not.toContain(BEARER_TOKEN);

    const me = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'token-site',
        path: '/api/me'
      })
    );
    expect(me.isError).toBe(false);
    expect(me.data.status).toBe(200);
  });

  it('registers a configured profile and logs in with the latest stored account', async () => {
    const registered = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        profile: 'profile-one'
      })
    );
    expect(registered.isError).toBe(false);
    expect(registered.data).toMatchObject({
      success: true,
      accountSource: 'profile',
      username: 'profile-one@example.test',
      displayName: 'Profile One'
    });
    expect(JSON.stringify(registered.data)).not.toContain(PROFILE_PASSWORD);

    await callTool(running!, WEB_TOKEN, webSessionId, 'web_logout', { target: 'token-site' });

    const login = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', {
        target: 'token-site',
        account: 'latest'
      })
    );
    expect(login.isError).toBe(false);
    expect(login.data.success).toBe(true);
    expect(login.data.accountId).toBe(registered.data.accountId);
    expect(JSON.stringify(login.data)).not.toContain(PROFILE_PASSWORD);
  });

  it('lists stored accounts without secrets and rejects unknown account ids', async () => {
    const listed = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_accounts', { target: 'token-site' })
    );
    expect(listed.isError).toBe(false);
    const accounts = listed.data.accounts as Array<Record<string, unknown>>;
    expect(accounts.length).toBeGreaterThan(0);
    for (const account of accounts) {
      expect(account).not.toHaveProperty('password');
      expect(account.target).toBe('token-site');
    }
    const serialized = JSON.stringify(listed.data);
    expect(serialized).not.toContain(PROVIDED_PASSWORD);
    expect(serialized).not.toContain(PROFILE_PASSWORD);

    const unknown = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_login', {
        target: 'token-site',
        account: 'does-not-exist'
      })
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.data.error).toBe('account_not_found');
  });

  it('rejects invalid registration input without contacting the target', async () => {
    const both = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        profile: 'profile-one',
        username: 'other@example.test',
        password: 'OtherPass123!'
      })
    );
    expect(both.isError).toBe(true);
    expect(both.data.error).toBe('registration_input_invalid');

    const unknownProfile = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        profile: 'no-such-profile'
      })
    );
    expect(unknownProfile.isError).toBe(true);
    expect(unknownProfile.data.error).toBe('profile_not_found');

    const missingPassword = await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
      target: 'token-site',
      username: 'only-user@example.test'
    });
    const missingResult = missingPassword.body.result as
      | { content?: Array<{ text?: string }>; isError?: boolean }
      | undefined;
    expect(missingResult?.isError).toBe(true);
    expect(missingResult?.content?.[0]?.text ?? '').toContain('username and password');
  });

  it('does not store an account or keep a session when registration is rejected', async () => {
    const username = `duplicate-${Date.now().toString(36)}@example.test`;
    const first = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        username,
        password: PROVIDED_PASSWORD
      })
    );
    expect(first.data.success).toBe(true);

    const before = JSON.parse(readFileSync(accountsFile, 'utf8')) as { accounts: unknown[] };

    const duplicate = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_register', {
        target: 'token-site',
        username,
        password: PROVIDED_PASSWORD
      })
    );
    expect(duplicate.isError).toBe(false);
    expect(duplicate.data).toMatchObject({ success: false, credentialsSaved: false });
    expect(JSON.stringify(duplicate.data)).not.toContain(PROVIDED_PASSWORD);

    const after = JSON.parse(readFileSync(accountsFile, 'utf8')) as { accounts: unknown[] };
    expect(after.accounts.length).toBe(before.accounts.length);

    const me = readToolResult(
      await callTool(running!, WEB_TOKEN, webSessionId, 'web_fetch', {
        target: 'token-site',
        path: '/api/me'
      })
    );
    expect(me.isError).toBe(true);
    expect(me.data.error).toBe('not_authenticated');
  });
});
