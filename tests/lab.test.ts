import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningMcpServer } from '../src/types/index.js';
import {
  bootServer,
  callTool,
  createWorkspaceFixture,
  deleteSession,
  initializeSession,
  listTools,
  sendInitialized,
  type WorkspaceFixture
} from './support.js';

const OWNER_TOKEN = 'lab-owner-0123456789abcdef0123456789abcdef0123456789';
const OTHER_TOKEN = 'lab-other-0123456789abcdef0123456789abcdef0123456789';

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> & { isError?: boolean } {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return { isError: result?.isError === true, ...JSON.parse(text ?? '{}') as Record<string, unknown> };
}

describe('Lab fingerprint and phishing simulation', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let ownerSession: string;
  let otherSession: string;
  let origin: string;

  beforeAll(async () => {
    fixture = createWorkspaceFixture([
      { id: 'lab-owner', token: OWNER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] },
      { id: 'lab-other', token: OTHER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] }
    ]);
    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });
    origin = new URL(running.address.url).origin;

    const ownerInit = await initializeSession(running, OWNER_TOKEN);
    ownerSession = ownerInit.sessionId!;
    await sendInitialized(running, OWNER_TOKEN, ownerSession);

    const otherInit = await initializeSession(running, OTHER_TOKEN);
    otherSession = otherInit.sessionId!;
    await sendInitialized(running, OTHER_TOKEN, otherSession);
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, OWNER_TOKEN, ownerSession).catch(() => undefined);
      await deleteSession(running, OTHER_TOKEN, otherSession).catch(() => undefined);
      await running.shutdown('test_cleanup');
    }
    fixture?.cleanup();
  });

  it('registers lab tools for web.inspect clients and hides them from others', async () => {
    const tools = (await listTools(running, OWNER_TOKEN, ownerSession)).map((tool) => tool.name);
    expect(tools).toContain('lab_fingerprint_publish');
    expect(tools).toContain('lab_fingerprint_status');
    expect(tools).toContain('lab_fingerprint_list');
    expect(tools).toContain('lab_phish_publish');
    expect(tools).toContain('lab_phish_status');
    expect(tools).toContain('lab_phish_list');

    const readOnlyTools = (await listTools(running, OTHER_TOKEN, otherSession)).map((tool) => tool.name);
    expect(readOnlyTools).toContain('lab_fingerprint_publish');
  });

  it('collects fingerprint tiers, bounds text, and keeps results client-scoped', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_fingerprint_publish', {
      label: 'HP sendiri',
      ttlMs: 3_600_000
    }, 10));
    expect(published.isError).toBe(false);
    expect(published.status).toBe('pending');
    expect(String(published.url)).toContain('/lab/fp/');

    const token = String(published.token);
    const page = await fetch(`${origin}/lab/fp/${token}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Pemeriksaan perangkat');
    expect(html).toContain('tier1');
    expect(html).toContain('/data');
    const pageScript = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    expect(pageScript.length).toBeGreaterThan(100);
    expect(() => new Function(pageScript)).not.toThrow();

    const longString = 'a'.repeat(2000);
    const tier1 = await fetch(`${origin}/lab/fp/${token}/data`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tier: 'tier1',
        data: {
          userAgent: longString,
          nested: { screenWidth: 1080, touch: true },
          __proto__: { polluted: true },
          'bad key': 'ignored'
        }
      })
    });
    expect(tier1.status).toBe(200);

    const tier2 = await fetch(`${origin}/lab/fp/${token}/data`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'tier2', data: { geolocation: { latitude: -6.2 } } })
    });
    expect(tier2.status).toBe(200);

    const status = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_fingerprint_status', {
      token
    }, 11));
    expect(status.isError).toBe(false);
    expect(status.status).toBe('collected');
    expect(status.openedAt).toBeTypeOf('string');
    const tiers = status.tiers as Record<string, Record<string, unknown>>;
    expect(String(tiers.tier1?.userAgent).length).toBe(512);
    const nested = tiers.tier1?.nested as Record<string, unknown>;
    expect(nested.screenWidth).toBe(1080);
    expect((tiers.tier1 as Record<string, unknown>)['bad key']).toBeUndefined();
    expect((tiers.tier2?.geolocation as Record<string, unknown>).latitude).toBe(-6.2);
    const server = status.server as Record<string, unknown>;
    expect(server).toBeTruthy();
    expect(server.userAgent).toBeTypeOf('string');

    const otherStatus = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'lab_fingerprint_status', {
      token
    }, 12));
    expect(otherStatus.isError).toBe(true);
    expect(otherStatus.error).toBe('lab_not_found');

    const otherList = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'lab_fingerprint_list', {}, 13));
    expect(otherList.isError).toBe(false);
    expect((otherList.links as Array<Record<string, unknown>>).some((item) => item.token === token)).toBe(false);

    const list = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_fingerprint_list', {}, 14));
    expect(list.isError).toBe(false);
    expect((list.links as Array<Record<string, unknown>>).some((item) => item.token === token)).toBe(true);
  });

  it('records phishing simulation events without storing credential values', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_phish_publish', {
      label: 'Simulasi login',
      ttlMs: 3_600_000,
      page: {
        brand: 'Nexa Cloud',
        headline: 'Masuk ke akun',
        successHeadline: 'Verifikasi berhasil',
        accentColor: '#0ea5e9',
        theme: 'light'
      }
    }, 20));
    expect(published.isError).toBe(false);
    expect(published.status).toBe('pending');
    expect(String(published.url)).toContain('/lab/phish/');

    const token = String(published.token);
    const page = await fetch(`${origin}/lab/phish/${token}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Masuk ke akun');
    expect(html).toContain('Verifikasi berhasil');
    expect(html).toContain('id="loginForm"');
    expect(html).toContain('/event');
    expect(html).toContain('Security awareness simulation');
    const pageScript = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    expect(pageScript.length).toBeGreaterThan(100);
    expect(() => new Function(pageScript)).not.toThrow();

    const opened = await fetch(`${origin}/lab/phish/${token}/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'opened',
        device: { platform: 'Android 14', screen: { width: 1080, height: 2400 } }
      })
    });
    expect(opened.status).toBe(200);

    const submitted = await fetch(`${origin}/lab/phish/${token}/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'submitted',
        username: 'victim@example.com',
        password: 'super-secret-value',
        input: {
          usernameLength: 18,
          passwordLength: 18,
          filledFields: ['email', 'password'],
          password: 'super-secret-value'
        }
      })
    });
    expect(submitted.status).toBe(200);

    const status = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_phish_status', {
      token
    }, 21));
    expect(status.isError).toBe(false);
    expect(status.status).toBe('submitted');
    expect(Number(status.eventCount)).toBeGreaterThanOrEqual(2);
    const events = status.events as Array<Record<string, unknown>>;
    const submittedEvent = events.find((event) => event.type === 'submitted');
    expect(submittedEvent).toBeTruthy();
    const input = submittedEvent?.input as Record<string, unknown>;
    expect(input.usernameLength).toBe(18);
    expect(input.passwordLength).toBe(18);

    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toContain('victim@example.com');

    const successPage = await fetch(`${origin}/lab/phish/${token}/success`);
    expect(successPage.status).toBe(200);
    expect(await successPage.text()).toContain('Verifikasi berhasil');

    const otherStatus = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'lab_phish_status', {
      token
    }, 22));
    expect(otherStatus.isError).toBe(true);
    expect(otherStatus.error).toBe('lab_not_found');

    const list = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'lab_phish_list', {}, 23));
    expect(list.isError).toBe(false);
    const found = (list.links as Array<Record<string, unknown>>).find((item) => item.token === token);
    expect(found?.status).toBe('submitted');
  });

  it('returns 404 for unknown or expired lab tokens', async () => {
    const missingFp = await fetch(`${origin}/lab/fp/${'a'.repeat(24)}`);
    expect(missingFp.status).toBe(404);
    const missingPhish = await fetch(`${origin}/lab/phish/${'b'.repeat(24)}`);
    expect(missingPhish.status).toBe(404);

    const badEvent = await fetch(`${origin}/lab/phish/${'c'.repeat(24)}/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'opened' })
    });
    expect(badEvent.status).toBe(404);
  });
});
