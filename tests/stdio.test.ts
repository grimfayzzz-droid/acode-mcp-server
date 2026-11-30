import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
// A cold `node --import tsx` startup can take ~23s on slow PRoot/Android
// filesystems, so the first initialize needs more headroom than 15s.
const REQUEST_TIMEOUT_MS = 45_000;

interface StdioHarness {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdout: () => string;
  readonly stderr: () => string;
  request(id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function startStdio(): StdioHarness {
  const tempDir = mkdtempSync(join(tmpdir(), 'acode-mcp-stdio-test-'));
  const webTargetsFile = join(tempDir, 'web-targets.json');
  writeFileSync(webTargetsFile, JSON.stringify({ version: 1, targets: [] }), 'utf8');

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MCP_')) delete env[key];
  }
  Object.assign(env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    MCP_TUI: 'off',
    MCP_WORKSPACE_ROOTS: REPO_ROOT,
    MCP_WEB_TARGETS_FILE: webTargetsFile,
    MCP_LOG_FILE: join(tempDir, 'server.ndjson'),
    MCP_AUDIT_FILE: join(tempDir, 'audit.ndjson'),
    MCP_ACCOUNTS_FILE: join(tempDir, 'accounts.json')
  });

  const child = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'src', 'stdio.ts')], {
    cwd: REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stdoutBuffer = '';
  let stdoutText = '';
  let stderrText = '';
  const waiters = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutText += chunk;
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        for (const waiter of waiters.values()) {
          waiter.reject(new Error(`Non-JSON stdout frame: ${line.slice(0, 200)}`));
        }
        waiters.clear();
        continue;
      }
      const id = typeof message.id === 'number' ? message.id : -1;
      const waiter = waiters.get(id);
      if (waiter) {
        waiters.delete(id);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.on('data', (chunk: string) => { stderrText += chunk; });

  let closed = false;
  let closing: Promise<void> | null = null;

  return {
    child,
    stdout: () => stdoutText,
    stderr: () => stderrText,
    request(id, method, params) {
      if (closed) return Promise.reject(new Error('stdio process is closed'));
      const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`Timed out waiting for ${method} (id ${id}); stdout=${stdoutText.slice(0, 500)}`));
        }, REQUEST_TIMEOUT_MS);
        timer.unref();
        waiters.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); }
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
      return promise;
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 5000);
        timer.unref();
        child.once('close', () => {
          clearTimeout(timer);
          rmSync(tempDir, { recursive: true, force: true });
          resolve();
        });
        child.stdin.end();
      });
      return closing;
    }
  };
}

const harnesses: StdioHarness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.close();
  }
});

function toolText(response: Record<string, unknown>): string {
  const result = response.result as { content?: Array<{ text?: string }> } | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return text ?? '{}';
}

describe('STDIO MCP transport', () => {
  it('keeps stdout as JSON-RPC only and uses the shared tool registry', async () => {
    const harness = startStdio();
    harnesses.push(harness);

    const initialize = await harness.request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'vitest-opencode', version: '1.0.0' }
    });
    expect(initialize.result).toMatchObject({
      serverInfo: { name: 'acode-mcp-server' },
      capabilities: { tools: {} }
    });

    harness.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const listed = await harness.request(2, 'tools/list');
    const tools = (listed.result as { tools?: Array<{ name: string }> }).tools ?? [];
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('system_runtime');
    expect(names).toContain('website_check');
    expect(names).toContain('security_http_assess');
    expect(names).toContain('project_package');
    expect(names).not.toContain('terminal_exec');
    expect(names).not.toContain('file_create');

    const called = await harness.request(3, 'tools/call', { name: 'system_runtime', arguments: {} });
    const runtime = JSON.parse(toolText(called)) as Record<string, unknown>;
    expect(runtime).toMatchObject({ node: process.version, pid: harness.child.pid });

    const stdout = harness.stdout();
    expect(stdout.trim()).not.toBe('');
    for (const line of stdout.trim().split('\n')) {
      const message = JSON.parse(line) as Record<string, unknown>;
      expect(message.jsonrpc).toBe('2.0');
    }
    expect(stdout).not.toContain('\x1b[');
    expect(stdout).not.toContain('ACODE MCP SERVER');
    expect(harness.stderr()).not.toContain('\x1b[');
  });
});
