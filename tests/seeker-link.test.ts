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

const OWNER_TOKEN = 'seeker-link-owner-0123456789abcdef0123456789abcdef012345';
const OTHER_TOKEN = 'seeker-link-other-0123456789abcdef0123456789abcdef012345';

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> & { isError?: boolean } {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return { isError: result?.isError === true, ...JSON.parse(text ?? '{}') as Record<string, unknown> };
}

describe('Seeker local link tools', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let ownerSession: string;
  let otherSession: string;
  let origin: string;

  beforeAll(async () => {
    fixture = createWorkspaceFixture([
      { id: 'link-owner', token: OWNER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] },
      { id: 'link-other', token: OTHER_TOKEN, permissions: [], workspaces: ['alpha'] }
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

  it('registers link tools only for web.inspect clients', async () => {
    const ownerTools = (await listTools(running, OWNER_TOKEN, ownerSession)).map((tool) => tool.name);
    expect(ownerTools).toContain('seeker_link_create');
    expect(ownerTools).toContain('seeker_link_status');

    const otherTools = (await listTools(running, OTHER_TOKEN, otherSession)).map((tool) => tool.name);
    expect(otherTools).not.toContain('seeker_link_create');
    expect(otherTools).not.toContain('seeker_link_status');
    expect(otherTools).toContain('seeker');
  });

  it('runs the consent + result flow end to end', async () => {
    const created = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_create', {
      label: 'Test perangkat sendiri',
      pageTitle: 'Halaman Test',
      message: 'Ini cuma test internal.',
      buttonLabel: 'Klik di sini'
    }, 30));
    expect(created.isError).toBe(false);
    expect(created.status).toBe('pending');
    expect(created.pageTitle).toBe('Halaman Test');
    expect(created.message).toBe('Ini cuma test internal.');
    expect(created.buttonLabel).toBe('Klik di sini');

    const token = String(created.token);
    expect(String(created.url)).toContain('127.0.0.1');
    expect(String(created.url)).toContain(`/seeker/${token}`);

    const page = await fetch(`${origin}/seeker/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('Halaman Test');
    expect(html).toContain('Ini cuma test internal.');
    expect(html).toContain('Klik di sini');
    expect(html).toContain('tidak mengirim apa pun otomatis');
    expect(html).toContain('/seeker/');

    const pending = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_status', { token }, 31));
    expect(pending.isError).toBe(false);
    expect(pending.status).toBe('pending');
    expect(pending.location).toBeNull();

    const submitted = await fetch(`${origin}/seeker/${token}/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        latitude: -6.914927,
        longitude: 107.6102367,
        accuracyMeters: 12.5,
        capturedAt: new Date().toISOString()
      })
    });
    expect(submitted.status).toBe(200);
    const submission = await submitted.json() as { status: string; mapUrl: string };
    expect(submission.status).toBe('ok');
    expect(submission.mapUrl).toContain('-6.914927,107.6102367');

    const completed = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_status', { token }, 32));
    expect(completed.isError).toBe(false);
    expect(completed.status).toBe('completed');
    const location = completed.location as Record<string, unknown>;
    expect(location.latitude).toBe(-6.914927);
    expect(location.longitude).toBe(107.6102367);
    expect(location.source).toBe('browser-geolocation');
    expect(location.mapUrl).toContain('google.com/maps');

    const secondSubmit = await fetch(`${origin}/seeker/${token}/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ latitude: 0, longitude: 0 })
    });
    expect(secondSubmit.status).toBe(400);
    expect((await secondSubmit.json() as { error: string }).error).toBe('link_already_completed');
  });

  it('rejects unknown or foreign tokens', async () => {
    const missing = toolData(await callTool(running, OWNER_TOKEN, ownerSession, 'seeker_link_status', {
      token: 'AAAAAAAAAAAAAAAAAAAAAAAA'
    }, 33));
    expect(missing.isError).toBe(true);
    expect(missing.error).toBe('link_not_found');

    const page = await fetch(`${origin}/seeker/AAAAAAAAAAAAAAAAAAAAAAAA`);
    expect(page.status).toBe(404);
  });

  it('uses MCP_PUBLIC_BASE_URL when configured', async () => {
    const pubFixture = createWorkspaceFixture([
      { id: 'link-owner', token: OWNER_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] }
    ]);
    const pubRunning = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: pubFixture.alpha }],
      clientsFile: pubFixture.clientsFile,
      publicBaseUrl: 'https://example.test/tunnel/'
    });
    try {
      const init = await initializeSession(pubRunning, OWNER_TOKEN);
      const sid = init.sessionId!;
      await sendInitialized(pubRunning, OWNER_TOKEN, sid);
      const created = toolData(await callTool(pubRunning, OWNER_TOKEN, sid, 'seeker_link_create', { label: 'Pub' }, 40));
      expect(created.isError).toBe(false);
      expect(String(created.url)).toMatch(/^https:\/\/example\.test\/tunnel\/seeker\//);
      await deleteSession(pubRunning, OWNER_TOKEN, sid).catch(() => undefined);
    } finally {
      await pubRunning.shutdown('test_cleanup');
      pubFixture.cleanup();
    }
  });
});
