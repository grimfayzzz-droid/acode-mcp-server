import { afterEach, describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { parseEnv } from '../src/config/env.js';
import { startServer } from '../src/server.js';
import type { RunningMcpServer } from '../src/types/index.js';
import { createLogger } from '../src/utils/logger.js';

const TEST_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('Bearer Token Authentication & Log Redaction', () => {
  let running: RunningMcpServer | null = null;

  afterEach(async () => {
    if (running) {
      await running.shutdown('test_cleanup');
      running = null;
    }
  });

  async function bootTestServer(logLines: string[] = []): Promise<RunningMcpServer> {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      MCP_ENDPOINT: '/mcp',
      MCP_BEARER_TOKEN: TEST_TOKEN,
      LOG_LEVEL: 'info'
    });

    const destination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      }
    });

    const logger = createLogger({ level: 'info', nodeEnv: 'test', destination });
    running = await startServer(config, logger);
    return running;
  }

  it('rejects requests to /mcp without an Authorization header', async () => {
    const srv = await bootTestServer();

    const response = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
    const body = (await response.json()) as { error: string; error_description: string };
    expect(body.error).toBe('invalid_token');
    expect(body.error_description).toContain('Missing');
  });

  it('rejects requests with malformed Authorization schemes or invalid bearer tokens', async () => {
    const srv = await bootTestServer();

    const basicRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: 'Basic dXNlcjpwYXNz',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    expect(basicRes.status).toBe(401);

    const wrongToken = 'wrong-token-0000000000000000000000000000000000000000000000000000';
    const invalidRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wrongToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });

    expect(invalidRes.status).toBe(401);
    const body = (await invalidRes.json()) as { error: string };
    expect(body.error).toBe('invalid_token');
  });

  it('accepts valid Bearer token, initializes MCP session, and never logs secrets', async () => {
    const logLines: string[] = [];
    const srv = await bootTestServer(logLines);

    const response = await fetch(srv.address.url, {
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
          clientInfo: { name: 'codex-test', version: '1.0.0' }
        }
      })
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeTruthy();

    const combinedLogs = logLines.join('\n');
    expect(combinedLogs).not.toContain(TEST_TOKEN);
  });

  it('blocks DNS rebinding via disallowed Host or Origin headers', async () => {
    const srv = await bootTestServer();

    const badOriginRes = await fetch(srv.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });

    expect(badOriginRes.status).toBe(403);
  });
});
