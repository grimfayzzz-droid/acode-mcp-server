import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunningMcpServer } from '../src/types/index.js';
import {
  bootServer,
  callTool,
  createWorkspaceFixture,
  deleteSession,
  initializeSession,
  sendInitialized,
  type WorkspaceFixture
} from './support.js';

const GEO_TOKEN = 'seeker-geo-token-0123456789abcdef0123456789abcdef0123456789';
const TEST_KEY = 'test-geoapify-key';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '142.250.190.78', family: 4 }])
}));

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return { isError: result?.isError === true, ...JSON.parse(text ?? '{}') as Record<string, unknown> };
}

async function startClient(options: { geoapifyApiKey?: string }): Promise<{
  running: RunningMcpServer;
  fixture: WorkspaceFixture;
  sessionId: string;
}> {
  const fixture = createWorkspaceFixture([
    { id: 'geo-client', token: GEO_TOKEN, permissions: ['web.inspect'], workspaces: ['alpha'] }
  ]);
  const running = await bootServer({
    workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
    clientsFile: fixture.clientsFile,
    ...options
  });
  const init = await initializeSession(running, GEO_TOKEN);
  const sessionId = init.sessionId!;
  await sendInitialized(running, GEO_TOKEN, sessionId);
  return { running, fixture, sessionId };
}

describe('Seeker geo tool', () => {
  it('returns a Maps search link when no API key is configured', async () => {
    const { running, fixture, sessionId } = await startClient({});
    try {
      const response = await callTool(running, GEO_TOKEN, sessionId, 'seeker_geo', {
        address: 'Jl. Merdeka No. 1, Bandung'
      });
      expect(response.status).toBe(200);
      const data = toolData(response);
      expect(data.isError).toBe(false);
      expect(data.mode).toBe('link_only');
      expect(data.link).toBe(
        'https://www.google.com/maps/search/?api=1&query=Jl.%20Merdeka%20No.%201%2C%20Bandung'
      );
      expect(data.query).toBe('Jl. Merdeka No. 1, Bandung');
      expect(JSON.stringify(data)).not.toContain(TEST_KEY);
    } finally {
      await deleteSession(running, GEO_TOKEN, sessionId).catch(() => undefined);
      await running.shutdown('test_cleanup');
      fixture.cleanup();
    }
  });

  it('geocodes an address into coordinates and a Maps link when a key is configured', async () => {
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://api.geoapify.com/v1/geocode/search')) {
        return Promise.resolve(new Response(JSON.stringify({
          results: [{
            lat: -6.9175,
            lon: 107.6191,
            formatted: 'Jl. Merdeka, Bandung, West Java, Indonesia',
            place_id: 'test-place-id',
            result_type: 'street'
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return originalFetch(input, init);
    });

    const { running, fixture, sessionId } = await startClient({ geoapifyApiKey: TEST_KEY });
    try {
      const response = await callTool(running, GEO_TOKEN, sessionId, 'seeker_geo', {
        address: 'Jl. Merdeka, Bandung'
      });
      expect(response.status).toBe(200);
      const data = toolData(response);
      expect(data.isError).toBe(false);
      expect(data.mode).toBe('geocoded');
      expect(data.latitude).toBe(-6.9175);
      expect(data.longitude).toBe(107.6191);
      expect(data.link).toBe('https://www.google.com/maps?q=-6.9175,107.6191');
      expect(data.formattedAddress).toBe('Jl. Merdeka, Bandung, West Java, Indonesia');
      expect(data.placeId).toBe('test-place-id');
      expect(data.types).toEqual(['street']);
      expect(JSON.stringify(data)).not.toContain(TEST_KEY);
      expect(fetchSpy.mock.calls.some(([input]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return url.startsWith('https://api.geoapify.com/v1/geocode/search');
      })).toBe(true);
    } finally {
      await deleteSession(running, GEO_TOKEN, sessionId).catch(() => undefined);
      await running.shutdown('test_cleanup');
      fixture.cleanup();
      fetchSpy.mockRestore();
    }
  });
});
