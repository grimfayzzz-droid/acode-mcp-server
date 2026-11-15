import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

interface JsonRpcPayload {
  jsonrpc: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function parseMcpHttpBody(response: Response): Promise<JsonRpcPayload> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();

  if (contentType.includes('application/json')) {
    return JSON.parse(text) as JsonRpcPayload;
  }

  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0);

    const lastLine = dataLines.at(-1);
    if (!lastLine) {
      throw new Error(`Empty SSE stream body: ${text}`);
    }
    return JSON.parse(lastLine) as JsonRpcPayload;
  }

  throw new Error(`Unexpected Content-Type "${contentType}": ${text}`);
}

async function waitForHealth(url: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      lastError = new Error(`Health returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`Server did not become healthy within ${timeoutMs}ms: ${String(lastError)}`);
}

async function main(): Promise<void> {
  const distEntry = resolve(process.cwd(), 'dist/server.js');
  if (!existsSync(distEntry)) {
    throw new Error('dist/server.js not found. Run "npm run build" before verify:runtime.');
  }

  const testPort = 3399;
  const testToken = randomBytes(32).toString('hex');
  const baseUrl = `http://127.0.0.1:${testPort}`;

  const child = spawn(process.execPath, [distEntry], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: String(testPort),
      MCP_ENDPOINT: '/mcp',
      MCP_BEARER_TOKEN: testToken,
      LOG_LEVEL: 'silent'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderrOutput = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrOutput += chunk.toString('utf8');
  });

  try {
    const health = await waitForHealth(`${baseUrl}/health`, 10000);
    if (health.status !== 'ok' || health.transport !== 'streamable-http') {
      throw new Error(`Unexpected health payload: ${JSON.stringify(health)}`);
    }

    // Verify unauthenticated request is rejected
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    });
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 for missing auth, got ${unauthRes.status}`);
    }

    // Verify MCP initialize handshake
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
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
          clientInfo: { name: 'verify-runtime', version: '0.1.0' }
        }
      })
    });

    if (initRes.status !== 200) {
      throw new Error(`Initialize failed with HTTP ${initRes.status}: ${await initRes.text()}`);
    }

    const sessionId = initRes.headers.get('mcp-session-id');
    if (!sessionId) {
      throw new Error('Missing mcp-session-id header on initialize response');
    }

    const initJson = await parseMcpHttpBody(initRes);
    if (!initJson.result || typeof initJson.result !== 'object') {
      throw new Error(`Missing initialize result: ${JSON.stringify(initJson)}`);
    }

    // Send notifications/initialized
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      })
    });
    if (notifRes.status !== 202 && notifRes.status !== 200) {
      throw new Error(`notifications/initialized failed with ${notifRes.status}`);
    }

    // Verify ping
    const pingRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'ping'
      })
    });
    if (pingRes.status !== 200) {
      throw new Error(`Ping failed with ${pingRes.status}`);
    }
    const pingJson = await parseMcpHttpBody(pingRes);
    if (!pingJson.result) {
      throw new Error(`Unexpected ping response: ${JSON.stringify(pingJson)}`);
    }

    // Verify permission-gated tool discovery
    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list'
      })
    });
    if (toolsRes.status !== 200) {
      throw new Error(`tools/list failed with ${toolsRes.status}`);
    }
    const toolsJson = await parseMcpHttpBody(toolsRes);
    const toolNames = ((toolsJson.result?.tools as Array<{ name?: string }> | undefined) ?? []).map(
      (tool) => tool.name
    );
    for (const expected of ['workspace_list', 'workspace_read_file', 'workspace_search', 'project_inspect']) {
      if (!toolNames.includes(expected)) {
        throw new Error(`tools/list missing expected read-only tool "${expected}": ${toolNames.join(', ')}`);
      }
    }
    if (toolNames.includes('workspace_write_file')) {
      throw new Error('Read-only client must not receive the workspace_write_file tool');
    }

    // Verify an audited read-only tool call end-to-end
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'workspace_read_file',
          arguments: { workspace: 'default', path: 'package.json' }
        }
      })
    });
    if (callRes.status !== 200) {
      throw new Error(`tools/call failed with ${callRes.status}`);
    }
    const callJson = await parseMcpHttpBody(callRes);
    const callResult = callJson.result as { isError?: boolean } | undefined;
    if (!callResult || callResult.isError === true) {
      throw new Error(`workspace_read_file returned an error: ${JSON.stringify(callJson)}`);
    }

    // Close session via DELETE
    const deleteRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'Mcp-Session-Id': sessionId
      }
    });
    if (deleteRes.status !== 200 && deleteRes.status !== 204) {
      throw new Error(`DELETE /mcp failed with ${deleteRes.status}`);
    }

    // Verify graceful shutdown on SIGTERM
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectExit(new Error('Process did not exit cleanly within 5000ms after SIGTERM'));
      }, 5000);

      child.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });

      child.kill('SIGTERM');
    });

    if (exitCode !== 0) {
      throw new Error(`Expected exit code 0 on SIGTERM, got ${String(exitCode)}. stderr: ${stderrOutput}`);
    }

    console.log('RUNTIME_VERIFICATION_OK', JSON.stringify({
      healthStatus: health.status,
      transport: health.transport,
      sessionLifecycle: 'verified',
      toolsListed: toolNames.length,
      toolCall: 'workspace_read_file',
      gracefulShutdownExitCode: exitCode
    }));
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
}

main().catch((err) => {
  console.error('RUNTIME_VERIFICATION_FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
