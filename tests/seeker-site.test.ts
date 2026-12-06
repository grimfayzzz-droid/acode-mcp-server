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

const OWNER_TOKEN = 'seeker-site-owner-0123456789abcdef0123456789abcdef0123456';
const OTHER_TOKEN = 'seeker-site-other-0123456789abcdef0123456789abcdef0123456';

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> & { isError?: boolean } {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return { isError: result?.isError === true, ...JSON.parse(text ?? '{}') as Record<string, unknown> };
}

function keyFromEditUrl(editUrl: unknown): string {
  return new URL(String(editUrl)).searchParams.get('key') ?? '';
}

describe('Seeker editable site', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let ownerSession: string;
  let otherSession: string;
  let origin: string;
  const logLines: string[] = [];

  beforeAll(async () => {
    fixture = createWorkspaceFixture([
      { id: 'site-owner', token: OWNER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] },
      { id: 'site-other', token: OTHER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] }
    ]);
    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile,
      logLines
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

  it('registers the editable site tools for web.inspect clients', async () => {
    const tools = (await listTools(running, OWNER_TOKEN, ownerSession)).map((tool) => tool.name);
    expect(tools).toContain('seeker_site_publish');
    expect(tools).toContain('seeker_site_update');
    expect(tools).toContain('seeker_link_list');

    const otherTools = (await listTools(running, OTHER_TOKEN, otherSession)).map((tool) => tool.name);
    expect(otherTools).toContain('seeker_site_publish');
  });

  it('publishes, renders, edits, and collects consent data end to end', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_site_publish', {
      label: 'Demo perangkat',
      ttlMs: 3_600_000,
      site: {
        pageTitle: 'Cek Perangkat',
        badge: 'Demo aman',
        headline: 'Bantu cek perangkat ini',
        subheadline: 'Data dikirim hanya setelah kamu setuju.',
        buttonLabel: 'Mulai cek',
        accentColor: '#ff8800',
        theme: 'light',
        nav: [{ label: 'Bantuan', href: 'https://example.com/help' }],
        showMap: true,
        collectDeviceInfo: true
      }
    }, 50));
    expect(published.isError).toBe(false);
    expect(published.status).toBe('pending');
    expect(String(published.shareUrl)).toContain('/seeker/');
    expect(String(published.editUrl)).toContain('/edit?key=');
    expect(published.mapUrl).toBeNull();

    const token = String(published.token);
    const editKey = keyFromEditUrl(published.editUrl);
    expect(editKey.length).toBeGreaterThanOrEqual(16);

    const page = await fetch(`${origin}/seeker/${token}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Bantu cek perangkat ini');
    expect(html).toContain('Demo aman');
    expect(html).toContain('https://example.com/help');
    expect(html).toContain('data-theme="light"');
    expect(html).toContain('Sertakan info perangkat');
    expect(html).toContain('/device');

    const wrongEdit = await fetch(`${origin}/seeker/${token}/edit?key=wrong-key-0123456789`);
    expect(wrongEdit.status).toBe(404);

    const editPage = await fetch(`${origin}/seeker/${token}/edit?key=${encodeURIComponent(editKey)}`);
    expect(editPage.status).toBe(200);
    const editorHtml = await editPage.text();
    expect(editorHtml).toContain('Seeker Studio');
    expect(editorHtml).toContain('Bantu cek perangkat ini');

    // The editor must reject script URLs, and every stored text must be escaped
    // rather than interpreted as HTML.
    const badNav = await fetch(`${origin}/seeker/${token}/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: editKey,
        site: { nav: [{ label: 'Rusak', href: 'javascript:alert(1)' }] }
      })
    });
    expect(badNav.status).toBe(400);
    expect((await badNav.json() as { error: string }).error).toBe('invalid_site');

    const updated = await fetch(`${origin}/seeker/${token}/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: editKey,
        site: {
          headline: '<script>alert(1)</script>',
          footer: 'Footer baru',
          accentColor: '#22cc88'
        }
      })
    });
    expect(updated.status).toBe(200);
    const updateBody = await updated.json() as { shareUrl: string; editUrl: string; mapsUrl: string | null };
    expect(updateBody.shareUrl).toBe(String(published.shareUrl));

    const updatedPage = await fetch(`${origin}/seeker/${token}`);
    const updatedHtml = await updatedPage.text();
    expect(updatedHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(updatedHtml).not.toContain('<script>alert(1)</script>');
    expect(updatedHtml).toContain('Footer baru');
    expect(updatedHtml).toContain('--accent:#22cc88');

    const device = await fetch(`${origin}/seeker/${token}/device`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userAgent: 'TestAgent/1.0',
        platform: 'Android 14',
        language: 'id-ID',
        languages: ['id-ID', 'en-US'],
        timezone: 'Asia/Jakarta',
        screenWidth: 1080,
        screenHeight: 2400,
        pixelRatio: 2.75,
        hardwareConcurrency: 8,
        deviceMemoryGb: 6,
        maxTouchPoints: 5,
        connectionType: '4g',
        capturedAt: new Date().toISOString(),
        extra: 'ignored'
      })
    });
    expect(device.status).toBe(200);

    const withDevice = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_status', {
      token
    }, 51));
    expect(withDevice.isError).toBe(false);
    expect(withDevice.status).toBe('pending');
    const deviceInfo = withDevice.device as Record<string, unknown>;
    expect(deviceInfo.platform).toBe('Android 14');
    expect(deviceInfo.screenWidth).toBe(1080);
    expect(deviceInfo.extra).toBeUndefined();

    const submitted = await fetch(`${origin}/seeker/${token}/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        latitude: -6.2,
        longitude: 106.816666,
        accuracyMeters: 20,
        capturedAt: new Date().toISOString()
      })
    });
    expect(submitted.status).toBe(200);
    expect((await submitted.json() as { mapUrl: string }).mapUrl).toContain('-6.2,106.816666');

    const completed = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_status', {
      token
    }, 52));
    expect(completed.isError).toBe(false);
    expect(completed.status).toBe('completed');
    expect(String(completed.mapUrl)).toContain('google.com/maps');
    const location = completed.location as Record<string, unknown>;
    expect(location.latitude).toBe(-6.2);

    const list = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_list', {}, 53));
    expect(list.isError).toBe(false);
    expect(Number(list.count)).toBeGreaterThanOrEqual(1);
    const links = list.links as Array<Record<string, unknown>>;
    const found = links.find((item) => item.token === token);
    expect(found?.status).toBe('completed');
    expect(found?.mapUrl).toBeTruthy();

    const secondDevice = await fetch(`${origin}/seeker/${token}/device`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'Late device' })
    });
    expect(secondDevice.status).toBe(400);
    expect((await secondDevice.json() as { error: string }).error).toBe('link_already_completed');

    const logText = logLines.join('');
    expect(logText).toContain('Seeker site ready');
    expect(logText).toContain('Seeker data received');
    expect(logText).toContain(String(published.shareUrl));
    expect(logText).not.toContain(editKey);
  });

  it('disables device collection when the site config turns it off', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_site_publish', {
      label: 'Tanpa perangkat',
      site: { collectDeviceInfo: false }
    }, 60));
    expect(published.isError).toBe(false);
    const token = String(published.token);

    const page = await fetch(`${origin}/seeker/${token}`);
    const html = await page.text();
    expect(html).not.toContain('Sertakan info perangkat');

    const device = await fetch(`${origin}/seeker/${token}/device`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'Android' })
    });
    expect(device.status).toBe(400);
    expect((await device.json() as { error: string }).error).toBe('device_disabled');
  });

  it('updates site config through MCP without changing the share URL', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_site_publish', {
      label: 'Update lewat MCP',
      site: { headline: 'Versi awal' }
    }, 70));
    const token = String(published.token);

    const updated = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_site_update', {
      token,
      site: { headline: 'Versi baru', theme: 'light' }
    }, 71));
    expect(updated.isError).toBe(false);
    expect(updated.shareUrl).toBe(String(published.shareUrl));
    expect(updated.editUrl).toBe(String(published.editUrl));

    const html = await (await fetch(`${origin}/seeker/${token}`)).text();
    expect(html).toContain('Versi baru');
    expect(html).toContain('data-theme="light"');
  });

  it('does not let another client read, update, or edit a site', async () => {
    const published = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_site_publish', {
      label: 'Milik owner',
      site: { headline: 'Privat' }
    }, 80));
    const token = String(published.token);
    const editKey = keyFromEditUrl(published.editUrl);

    const status = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'seeker_link_status', {
      token
    }, 81));
    expect(status.isError).toBe(true);
    expect(status.error).toBe('link_not_found');

    const update = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'seeker_site_update', {
      token,
      site: { headline: 'Dibajak' }
    }, 82));
    expect(update.isError).toBe(true);
    expect(update.error).toBe('link_not_found');

    const editor = await fetch(`${origin}/seeker/${token}/edit?key=${encodeURIComponent(editKey)}`);
    expect(editor.status).toBe(200);

    const otherList = toolData(await callTool(running, OTHER_TOKEN, otherSession, 'seeker_link_list', {}, 83));
    expect(otherList.isError).toBe(false);
    expect((otherList.links as Array<Record<string, unknown>>).some((item) => item.token === token)).toBe(false);
  });
});
