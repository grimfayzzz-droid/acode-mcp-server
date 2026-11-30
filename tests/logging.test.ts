import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { NdjsonFileSink } from '../src/logging/log-files.js';
import { LogRouter } from '../src/logging/log-router.js';
import {
  createServerRuntime,
  resolveConsoleMode,
  shouldEnableDashboard
} from '../src/logging/runtime.js';
import { resolveTerminalCapabilities } from '../src/ui/terminal.js';
import type { AppConfig, RunningMcpServer } from '../src/types/index.js';

const VALID_TOKEN = '9f8e7d6c5b4a392817263544536271809f8e7d6c5b4a39281726354453627180';
const tempDirs: string[] = [];

function makeConfig(overrides: Record<string, string> = {}): AppConfig {
  const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-logging-test-'));
  tempDirs.push(dir);
  return parseEnv({
    NODE_ENV: 'production',
    MCP_BEARER_TOKEN: VALID_TOKEN,
    MCP_WORKSPACE_ROOTS: `default=${dir}`,
    LOG_LEVEL: 'info',
    MCP_LOG_FILE: join(dir, 'logs', 'server.ndjson'),
    MCP_AUDIT_FILE: join(dir, 'logs', 'audit.ndjson'),
    ...overrides
  });
}

function captureStream(): { stream: Writable; output: () => string } {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    }
  });
  return { stream, output: () => output };
}

function ttyStream(columns = 100, rows = 30): Writable & {
  columns: number;
  rows: number;
  isTTY: boolean;
} {
  const stream = captureStream().stream as Writable & {
    columns: number;
    rows: number;
    isTTY: boolean;
  };
  stream.columns = columns;
  stream.rows = rows;
  stream.isTTY = true;
  return stream;
}

function caps(isTTY: boolean, columns = 100, rows = 30) {
  return resolveTerminalCapabilities({
    stream: isTTY ? ttyStream(columns, rows) : (captureStream().stream as Writable),
    env: { TERM: 'xterm-256color' },
    isTTY,
    columns,
    rows
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('NDJSON file sink', () => {
  it('writes 0600 files, rotates by size, and flushes pending data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-sink-test-'));
    tempDirs.push(dir);
    const file = join(dir, 'logs', 'server.ndjson');
    const sink = new NdjsonFileSink(file, { maxBytes: 1024, maxFiles: 2 });

    for (let index = 0; index < 30; index += 1) {
      sink.writeLine(JSON.stringify({ n: index, text: 'x'.repeat(80) }));
    }
    await sink.flush();

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);

    const current = readFileSync(file, 'utf8').trim().split('\n');
    const rotated = readFileSync(`${file}.1`, 'utf8').trim().split('\n');
    for (const line of [...current, ...rotated]) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

describe('LogRouter', () => {
  it('tees NDJSON to server and audit files while keeping audit separate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-router-test-'));
    tempDirs.push(dir);
    const serverFile = new NdjsonFileSink(join(dir, 'server.ndjson'));
    const auditFile = new NdjsonFileSink(join(dir, 'audit.ndjson'));
    const consoleLines: string[] = [];
    const events: string[] = [];
    const router = new LogRouter({
      serverFile,
      auditFile,
      consoleSink: (line) => consoleLines.push(line),
      eventSink: (event) => events.push(event.category)
    });

    const httpLine = JSON.stringify({
      level: 'info',
      time: new Date().toISOString(),
      msg: 'HTTP request completed',
      method: 'GET',
      path: '/health',
      statusCode: 200,
      durationMs: 3
    });
    const auditLine = JSON.stringify({
      level: 'info',
      time: new Date().toISOString(),
      msg: 'audit event',
      audit: true,
      operation: 'workspace_read_file',
      result: 'success',
      clientId: 'codex-cli',
      durationMs: 7
    });

    router.write(`${httpLine}\n${auditLine.slice(0, 30)}`);
    router.write(`${auditLine.slice(30)}\n`);
    await router.flush();

    const serverLines = readFileSync(join(dir, 'server.ndjson'), 'utf8').trim().split('\n');
    const auditLines = readFileSync(join(dir, 'audit.ndjson'), 'utf8').trim().split('\n');
    expect(serverLines).toHaveLength(2);
    expect(auditLines).toHaveLength(1);
    expect(JSON.parse(auditLines[0]!).audit).toBe(true);
    expect(consoleLines).toHaveLength(2);
    expect(events).toEqual(['HTTP', 'AUDIT']);
  });

  it('forwards malformed lines without throwing or losing them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acode-mcp-router-bad-test-'));
    tempDirs.push(dir);
    const serverFile = new NdjsonFileSink(join(dir, 'server.ndjson'));
    const consoleLines: string[] = [];
    const router = new LogRouter({
      serverFile,
      consoleSink: (line) => consoleLines.push(line)
    });

    expect(() => router.write('not-json\n')).not.toThrow();
    await router.flush();

    expect(consoleLines).toEqual(['not-json']);
    expect(readFileSync(join(dir, 'server.ndjson'), 'utf8')).toContain('not-json');
  });
});

describe('Runtime console/dashboard gating', () => {
  it('auto-enables the dashboard only for a sufficiently large interactive TTY', () => {
    const config = makeConfig();
    expect(shouldEnableDashboard(config, caps(true, 100, 30))).toBe(true);
    expect(shouldEnableDashboard(config, caps(true, 50, 30))).toBe(false);
    expect(shouldEnableDashboard(config, caps(true, 100, 12))).toBe(false);
    expect(shouldEnableDashboard(config, caps(false, 100, 30))).toBe(false);

    const forced = makeConfig({ MCP_TUI: 'on' });
    expect(shouldEnableDashboard(forced, caps(true, 50, 12))).toBe(true);

    const disabled = makeConfig({ MCP_TUI: 'off' });
    expect(shouldEnableDashboard(disabled, caps(true, 100, 30))).toBe(false);

    const json = makeConfig({ MCP_LOG_FORMAT: 'json' });
    expect(shouldEnableDashboard(json, caps(true, 100, 30))).toBe(false);
  });

  it('keeps non-TTY output as pure NDJSON', async () => {
    const config = makeConfig();
    const { stream, output } = captureStream();
    const runtime = createServerRuntime(config, {
      stream,
      env: {},
      isTTY: false,
      enableFiles: false
    });

    expect(runtime.consoleMode).toBe('json');
    expect(runtime.hasDashboard).toBe(false);

    runtime.logger.info(
      { method: 'GET', path: '/health', statusCode: 200, durationMs: 4 },
      'HTTP request completed'
    );
    await runtime.flush();

    const lines = output().trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.msg).toBe('HTTP request completed');
    expect(output()).not.toContain('\x1b[');
    expect(output()).not.toContain('\r');

    await runtime.stop();
  });

  it('uses pretty output on a TTY when the dashboard is disabled', async () => {
    const config = makeConfig({ MCP_TUI: 'off' });
    const stream = ttyStream(100, 30);
    const chunks: string[] = [];
    const originalWrite = stream.write.bind(stream);
    stream.write = ((chunk: string) => {
      chunks.push(chunk.toString());
      return originalWrite(chunk);
    }) as typeof stream.write;

    const runtime = createServerRuntime(config, {
      stream,
      env: { TERM: 'xterm-256color' },
      isTTY: true,
      enableFiles: false
    });

    expect(runtime.consoleMode).toBe('pretty');
    runtime.logger.info({ audit: true, operation: 'web_login', result: 'success', clientId: 'ronajiwa', durationMs: 10 }, 'audit event');
    await runtime.flush();
    await runtime.stop();

    const text = chunks.join('');
    expect(text).toContain('AUDIT');
    expect(text).toContain('web_login success');
    expect(text).not.toContain('{"level"');
  });

  it('renders a live dashboard frame and restores the terminal on stop', async () => {
    const config = makeConfig();
    const stream = ttyStream(100, 28);
    const chunks: string[] = [];
    const originalWrite = stream.write.bind(stream);
    stream.write = ((chunk: string) => {
      chunks.push(chunk.toString());
      return originalWrite(chunk);
    }) as typeof stream.write;

    const runtime = createServerRuntime(config, {
      stream,
      env: { TERM: 'xterm-256color' },
      isTTY: true,
      enableFiles: false
    });
    expect(runtime.consoleMode).toBe('dashboard');
    expect(runtime.dashboard).not.toBeNull();

    const fakeServer = {
      config,
      address: { host: '127.0.0.1', port: 3333, url: 'http://127.0.0.1:3333/mcp', healthUrl: 'http://127.0.0.1:3333/health' },
      getSessionSnapshot: () => [],
      startedAt: Date.now() - 5000
    } as unknown as RunningMcpServer;

    runtime.attach(fakeServer);
    runtime.logger.info({ method: 'GET', path: '/health', statusCode: 200, durationMs: 5 }, 'HTTP request completed');
    runtime.dashboard?.refresh();
    runtime.setStatus('stopping');
    await runtime.stop();

    const text = chunks.join('');
    expect(text).toContain('\x1b[?1049h');
    expect(text).toContain('ACODE MCP SERVER');
    expect(text).toContain('stopping (graceful shutdown)');
    expect(text).toContain('\x1b[?25h');
    expect(text).toContain('\x1b[?1049l');
    expect(text).not.toContain('{"level"');
  });

  it('resolves JSON for non-TTY and pretty for interactive fallback', () => {
    const config = makeConfig();
    expect(resolveConsoleMode(config, caps(false, 100, 30))).toBe('json');
    expect(resolveConsoleMode(makeConfig({ MCP_TUI: 'off' }), caps(true, 100, 30))).toBe('pretty');
    expect(
      resolveConsoleMode(makeConfig({ MCP_TUI: 'off', MCP_LOG_FORMAT: 'json' }), caps(true, 100, 30))
    ).toBe('json');
  });
});
