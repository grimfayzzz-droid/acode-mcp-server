import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import {
  Dashboard
} from '../src/ui/dashboard.js';
import { renderDashboard } from '../src/ui/dashboard.js';
import { EventStore } from '../src/ui/event-store.js';
import {
  formatLogLinePlain,
  formatLogRecord
} from '../src/ui/log-format.js';
import {
  resolveTerminalCapabilities,
  TerminalWriter,
  type TerminalCapabilities
} from '../src/ui/terminal.js';
import { createTheme, stripAnsi, visibleLength } from '../src/ui/theme.js';
import { playBootAnimation, playReadyBanner } from '../src/ui/startup-animation.js';
import type { AppConfig, SessionSummary } from '../src/types/index.js';

const VALID_TOKEN = '9f8e7d6c5b4a392817263544536271809f8e7d6c5b4a39281726354453627180';

function makeConfig(overrides: Record<string, string> = {}): AppConfig {
  return parseEnv({
    NODE_ENV: 'production',
    MCP_BEARER_TOKEN: VALID_TOKEN,
    MCP_WORKSPACE_ROOTS: 'default=.',
    LOG_LEVEL: 'info',
    ...overrides
  });
}

function makeStream(columns = 120, rows = 30): Writable & {
  columns: number;
  rows: number;
  isTTY: boolean;
} {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    }
  }) as Writable & { columns: number; rows: number; isTTY: boolean };
  stream.columns = columns;
  stream.rows = rows;
  stream.isTTY = true;
  return stream;
}

function captureStream(): { stream: Writable; output: () => string; clear: () => void } {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    }
  });
  return { stream, output: () => output, clear: () => (output = '') };
}

function capabilities(columns: number, rows: number): TerminalCapabilities {
  return resolveTerminalCapabilities({
    stream: makeStream(columns, rows),
    env: { TERM: 'xterm-256color' },
    isTTY: true,
    columns,
    rows
  });
}

function session(id: string, clientId = 'codex-cli', ageMs = 2000): SessionSummary {
  const now = Date.now();
  return {
    id,
    clientId,
    createdAt: now - ageMs - 10_000,
    lastActivityAt: now - ageMs
  };
}

describe('Terminal log formatter', () => {
  it('formats HTTP requests as one human line with compact metadata', () => {
    const event = formatLogRecord({
      level: 'info',
      time: '2026-11-16T10:11:12.000Z',
      msg: 'HTTP request completed',
      method: 'GET',
      path: '/health',
      statusCode: 200,
      durationMs: 12
    });

    expect(event.category).toBe('HTTP');
    expect(event.message).toBe('200 GET /health');
    expect(event.meta).toBe('12ms');
    expect(formatLogLinePlain(event)).toMatch(/^\d{2}:\d{2}:\d{2}\s+HTTP\s+200 GET \/health\s+12ms$/);
    expect(formatLogLinePlain(event)).not.toContain('{"level"');
  });

  it('formats audit records without leaking token material', () => {
    const event = formatLogRecord({
      level: 'info',
      time: '2026-11-16T10:11:12.000Z',
      audit: true,
      operation: 'web_login',
      result: 'success',
      clientId: 'ronajiwa',
      workspace: 'default',
      durationMs: 812,
      token: '[REDACTED]'
    });

    expect(event.category).toBe('AUDIT');
    expect(event.message).toBe('web_login success');
    expect(event.meta).toContain('ronajiwa');
    expect(event.meta).toContain('812ms');
    expect(event.meta).not.toContain('REDACTED');
  });

  it('strips ANSI and control characters from untrusted messages', () => {
    const event = formatLogRecord({
      level: 'warn',
      msg: '\u001b[31mevil\nmessage\twith controls',
      time: Date.now()
    });
    const line = formatLogLinePlain(event);
    expect(line).not.toContain('\u001b[');
    expect(line).not.toContain('\n');
    expect(line).toContain('evil message with controls');
  });

  it('aggregates session-close bursts by reason but not session opening', () => {
    const closeA = formatLogRecord({
      level: 'info',
      msg: 'Closing MCP session',
      reason: 'shutdown',
      sessionId: 'aaaaaaaa-1111',
      clientId: 'codex-cli',
      time: Date.now()
    });
    const closeB = formatLogRecord({
      level: 'info',
      msg: 'Closing MCP session',
      reason: 'shutdown',
      sessionId: 'bbbbbbbb-2222',
      clientId: 'codex-cli',
      time: Date.now()
    });
    const openA = formatLogRecord({
      level: 'info',
      msg: 'MCP session initialized',
      sessionId: 'aaaaaaaa-1111',
      clientId: 'codex-cli',
      time: Date.now()
    });
    const openB = formatLogRecord({
      level: 'info',
      msg: 'MCP session initialized',
      sessionId: 'bbbbbbbb-2222',
      clientId: 'codex-cli',
      time: Date.now()
    });

    expect(closeA.aggregateKey).toBe(closeB.aggregateKey);
    expect(openA.aggregateKey).not.toBe(openB.aggregateKey);
  });
});

describe('Event aggregation store', () => {
  function event(message: string, timestamp = Date.now()) {
    return formatLogRecord({ level: 'info', msg: message, time: timestamp });
  }

  it('collapses consecutive identical events inside the window', () => {
    const store = new EventStore(10, 1000);
    store.add(event('GET /health 200', 1000));
    store.add(event('GET /health 200', 1100));
    store.add(event('GET /health 200', 1500));

    const entries = store.snapshot();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.count).toBe(3);
  });

  it('starts a new entry outside the aggregation window and caps history', () => {
    const store = new EventStore(3, 500);
    store.add(event('same', 1000));
    store.add(event('same', 2000));
    expect(store.snapshot()).toHaveLength(2);

    store.add(event('a', 3000));
    store.add(event('b', 3001));
    store.add(event('c', 3002));
    expect(store.size).toBe(3);
    expect(store.snapshot(2).map((entry) => entry.event.message)).toEqual(['b', 'c']);
  });
});

describe('Dashboard layout', () => {
  const config = makeConfig();

  function dashboardData(sessions: readonly SessionSummary[] = []) {
    return {
      config,
      address: { host: '127.0.0.1', port: 3333, url: 'http://127.0.0.1:3333/mcp' },
      status: 'running' as const,
      startedAt: Date.now() - 12_000,
      sessions
    };
  }

  it('renders the full Ubuntu/Kali-style panels on a wide terminal', () => {
    const store = new EventStore();
    store.add(
      formatLogRecord({
        level: 'info',
        msg: 'HTTP request completed',
        method: 'GET',
        path: '/health',
        statusCode: 200,
        durationMs: 9,
        time: Date.now()
      })
    );
    const lines = renderDashboard(dashboardData([session('aaaa1111-bbbb')]), {
      events: store.snapshot(8),
      capabilities: capabilities(120, 30),
      logLines: 8,
      theme: createTheme(false, false)
    });
    const text = lines.join('\n');

    expect(text).toContain('ACODE MCP SERVER');
    expect(text).toContain('SYSTEM');
    expect(text).toContain('ENDPOINT');
    expect(text).toContain('CLIENTS');
    expect(text).toContain('ACTIVE SESSIONS');
    expect(text).toContain('WORKSPACES');
    expect(text).toContain('WEB EGRESS');
    expect(text).toContain('ACTIVITY');
    expect(text).toContain('http://127.0.0.1:3333/mcp');
    expect(text).toContain('200 GET /health');
    expect(text).toContain('active (running)');
    expect(text).not.toContain('{"level"');
    for (const line of lines) {
      expect(visibleLength(line)).toBeLessThanOrEqual(120);
    }
  });

  it('caps activity rows and keeps the newest events', () => {
    const store = new EventStore();
    for (let index = 0; index < 20; index += 1) {
      store.add(formatLogRecord({ level: 'info', msg: `event-${index}`, time: Date.now() + index }));
    }

    const lines = renderDashboard(dashboardData(), {
      events: store.snapshot(20),
      capabilities: capabilities(100, 30),
      logLines: 5,
      theme: createTheme(false, false)
    });
    const text = lines.join('\n');

    expect(text).toContain('event-19');
    expect(text).not.toContain('event-0');
    expect(text).not.toContain('event-14');
    expect(lines.filter((line) => /event-\d+/.test(line))).toHaveLength(5);
  });

  it('uses a compact responsive layout on narrow screens without overflowing', () => {
    const lines = renderDashboard(dashboardData([session('aaaa1111')]), {
      events: [],
      capabilities: capabilities(42, 18),
      logLines: 4,
      theme: createTheme(false, false)
    });
    const text = lines.join('\n');

    expect(text).toContain('ACODE MCP SERVER');
    expect(text).toContain('http://127.0.0.1:3333/mcp');
    expect(text).toContain('ACTIVITY');
    expect(text).not.toContain('\x1b[');
    for (const line of lines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(42);
    }
  });

  it('shows a stopping status during graceful shutdown', () => {
    const lines = renderDashboard(
      { ...dashboardData(), status: 'stopping' },
      { events: [], capabilities: capabilities(100, 24), logLines: 3, theme: createTheme(false, false) }
    );
    expect(lines.join('\n')).toContain('stopping (graceful shutdown)');
  });

  it('enters and restores the alternate screen and cursor', () => {
    const stream = makeStream(100, 24);
    const chunks: string[] = [];
    const originalWrite = stream.write.bind(stream);
    stream.write = ((chunk: string) => {
      chunks.push(chunk);
      return originalWrite(chunk);
    }) as typeof stream.write;

    const store = new EventStore();
    const dashboard = new Dashboard({
      stream,
      capabilities: capabilities(100, 24),
      eventStore: store,
      getData: () => dashboardData(),
      refreshMs: 1000,
      logLines: 4
    });

    dashboard.start();
    dashboard.stop();

    const output = chunks.join('');
    expect(output).toContain('\x1b[?1049h');
    expect(output).toContain('\x1b[?25l');
    expect(output).toContain('\x1b[?25h');
    expect(output).toContain('\x1b[?1049l');
  });
});

describe('Terminal writer safety', () => {
  it('writes cursor/screen restoration only once per state transition', () => {
    const { stream, output } = captureStream();
    const writer = new TerminalWriter(stream);
    writer.hideCursor();
    writer.hideCursor();
    writer.enterAlternateScreen();
    writer.enterAlternateScreen();
    writer.restore();
    writer.restore();

    const text = output();
    expect(count(text, '\x1b[?25l')).toBe(1);
    expect(count(text, '\x1b[?25h')).toBe(1);
    expect(count(text, '\x1b[?1049h')).toBe(1);
    expect(count(text, '\x1b[?1049l')).toBe(1);
  });
});

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('Startup phase separation', () => {
  const info = {
    service: 'acode-mcp-server',
    version: '0.1.1',
    environment: 'production',
    host: '127.0.0.1',
    port: 3333,
    endpoint: '/mcp',
    endpointUrl: 'http://127.0.0.1:3333/mcp',
    clients: 1,
    workspaces: ['default'],
    webTargets: 0,
    webLoginTargets: 0,
    kernel: 'Linux 6.6 arm64',
    nodeVersion: process.version,
    pid: process.pid
  };

  it('does not claim the service is running before the listener binds', async () => {
    const { stream, output } = captureStream();
    await playBootAnimation(info, { stream, env: {}, isTTY: false, mode: 'on', stepDelayMs: 0 });
    const text = output();
    expect(text).toContain('Started Acode MCP Server.');
    expect(text).not.toContain('active (running)');
    expect(text).not.toContain('╭');
  });

  it('prints the ready banner only in the post-bind phase', async () => {
    const { stream, output } = captureStream();
    await playReadyBanner(info, { stream, env: {}, isTTY: false, mode: 'on' });
    const text = output();
    expect(text).toContain('ACODE MCP SERVER');
    expect(text).toContain('active (running)');
    expect(text).toContain('http://127.0.0.1:3333/mcp');
  });
});
