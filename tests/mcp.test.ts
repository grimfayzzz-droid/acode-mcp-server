import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { startServer } from '../src/server.js';
import type { RunningMcpServer } from '../src/types/index.js';
import { createLogger } from '../src/utils/logger.js';

const TEST_TOKEN = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2';

async function parseMcpResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? '';
  const bodyText = await response.text();

  if (contentType.includes('application/json')) {
    return JSON.parse(bodyText) as Record<string, unknown>;
  }

  if (contentType.includes('text/event-stream')) {
    const dataLines = bodyText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0);
    const last = dataLines.at(-1);
    if (!last) {
      throw new Error(`No data frame in SSE response: ${bodyText}`);
    }
    return JSON.parse(last) as Record<string, unknown>;
  }

  throw new Error(`Unexpected response content-type "${contentType}": ${bodyText}`);
}

describe('MCP Streamable HTTP Lifecycle, Error Handling, and Graceful Shutdown', () => {
  let running: RunningMcpServer | null = null;

  afterEach(async () => {
    if (running) {
      await running.shutdown('test_cleanup');
      running = null;
    }
  });

  async function bootServer(overrides: Record<string, string> = {}): Promise<RunningMcpServer> {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      MCP_ENDPOINT: '/mcp',
      MCP_BEARER_TOKEN: TEST_TOKEN,
      MCP_REQUEST_SIZE_LIMIT: '4kb',
      LOG_LEVEL: 'silent',
      ...overrides
    });

    running = await startServer(
      config,
      createLogger({ level: 'silent', nodeEnv: 'test' })
    );
    return running;
  }

  it('completes initialize -> initialized -> ping -> DELETE session lifecycle', async () => {
    const srv = await bootServer();

    const initRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'openai-codex-cli', version: '0.1.0' }
        }
      })
    });

    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const initBody = await parseMcpResponse(initRes);
    expect(initBody.jsonrpc).toBe('2.0');
    expect(initBody.id).toBe(1);
    const result = initBody.result as { serverInfo?: { name?: string }; protocolVersion?: string };
    expect(result.serverInfo?.name).toBe('acode-mcp-server');

    const healthDuringSession = await fetch(srv.address.healthUrl);
    const healthJson = (await healthDuringSession.json()) as { activeSessions: number };
    expect(healthJson.activeSessions).toBe(1);

    const initializedRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId!
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      })
    });
    expect([200, 202]).toContain(initializedRes.status);

    const pingRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId!
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'ping'
      })
    });
    expect(pingRes.status).toBe(200);
    const pingBody = await parseMcpResponse(pingRes);
    expect(pingBody.result).toEqual({});

    const deleteRes = await fetch(srv.address.url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Mcp-Session-Id': sessionId!
      }
    });
    expect([200, 204]).toContain(deleteRes.status);

    const postDeleteRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId!
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })
    });
    expect(postDeleteRes.status).toBe(404);
  });

  it('rejects invalid MCP requests cleanly without stack traces', async () => {
    const srv = await bootServer();

    // 1. Malformed JSON
    const malformedRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: '{"jsonrpc": "2.0", broken'
    });
    expect(malformedRes.status).toBe(400);
    const malformedText = await malformedRes.text();
    expect(malformedText).not.toContain('at ');
    expect(JSON.parse(malformedText).error.code).toBe(-32700);

    // 2. Oversized request payload (> 4kb)
    const oversizedRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        padding: 'x'.repeat(8192)
      })
    });
    expect(oversizedRes.status).toBe(413);

    // 3. Wrong Content-Type
    const wrongTypeRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'text/plain',
        Accept: 'application/json, text/event-stream'
      },
      body: '{}'
    });
    expect(wrongTypeRes.status).toBe(415);

    // 4. Missing Accept header for Streamable HTTP
    const missingAcceptRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    expect(missingAcceptRes.status).toBe(406);

    // 5. Non-initialize request without Mcp-Session-Id
    const noSessionRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    expect(noSessionRes.status).toBe(400);

    // 6. Unknown Mcp-Session-Id
    const unknownSessionRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': '00000000-0000-4000-8000-000000000000'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    expect(unknownSessionRes.status).toBe(404);

    // 7. Unsupported HTTP method (PUT)
    const methodRes = await fetch(srv.address.url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`
      }
    });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get('allow')).toContain('POST');
  });

  it('shuts down gracefully, closes active sessions, and stops listening', async () => {
    const srv = await bootServer();

    const initRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'shutdown-test', version: '0.1.0' }
        }
      })
    });
    expect(initRes.status).toBe(200);

    await srv.shutdown('vitest_shutdown');
    running = null;

    expect(srv.httpServer.listening).toBe(false);
    await expect(fetch(srv.address.healthUrl)).rejects.toThrow();
  });
});
