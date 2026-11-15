import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { startServer } from '../src/server.js';
import type { HealthResponse, RunningMcpServer } from '../src/types/index.js';
import { createLogger } from '../src/utils/logger.js';

const TEST_TOKEN = 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1';

describe('Health Endpoint & HTTP Security Posture', () => {
  let running: RunningMcpServer | null = null;

  afterEach(async () => {
    if (running) {
      await running.shutdown('test_cleanup');
      running = null;
    }
  });

  it('returns 200 OK health payload without exposing secrets or stack traces', async () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      MCP_ENDPOINT: '/mcp',
      MCP_BEARER_TOKEN: TEST_TOKEN,
      LOG_LEVEL: 'silent'
    });

    running = await startServer(
      config,
      createLogger({ level: 'silent', nodeEnv: 'test' })
    );

    const response = await fetch(running.address.healthUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const rawText = await response.text();
    expect(rawText).not.toContain(TEST_TOKEN);

    const payload = JSON.parse(rawText) as HealthResponse;
    expect(payload.status).toBe('ok');
    expect(payload.service).toBe('acode-mcp-server');
    expect(payload.transport).toBe('streamable-http');
    expect(payload.endpoint).toBe('/mcp');
    expect(payload.activeSessions).toBe(0);
    expect(typeof payload.uptimeSeconds).toBe('number');
    expect(typeof payload.timestamp).toBe('string');
  });

  it('returns clean 404 JSON for unknown routes', async () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      MCP_BEARER_TOKEN: TEST_TOKEN,
      LOG_LEVEL: 'silent'
    });

    running = await startServer(
      config,
      createLogger({ level: 'silent', nodeEnv: 'test' })
    );

    const response = await fetch(`http://127.0.0.1:${running.address.port}/nonexistent`);
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('not_found');
  });
});
