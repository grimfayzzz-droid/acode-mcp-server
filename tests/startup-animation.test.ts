import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  playShutdownAnimation,
  playStartupAnimation,
  renderBanner,
  resolveStartupAnimationMode,
  type StartupInfo
} from '../src/ui/startup-animation.js';

const INFO: StartupInfo = {
  service: 'acode-mcp-server',
  version: '0.1.1',
  environment: 'development',
  host: '127.0.0.1',
  port: 3333,
  endpoint: '/mcp',
  endpointUrl: 'http://127.0.0.1:3333/mcp',
  clients: 3,
  workspaces: ['default'],
  webTargets: 1,
  webLoginTargets: 1,
  kernel: 'Linux 6.1.0 aarch64',
  nodeVersion: 'v22.23.4',
  pid: 4242
};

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

describe('Startup boot animation', () => {
  it('auto-disables outside a TTY and honors explicit overrides', () => {
    expect(resolveStartupAnimationMode(undefined, {}, false)).toBe('off');
    expect(resolveStartupAnimationMode(undefined, {}, true)).toBe('on');
    expect(resolveStartupAnimationMode(undefined, { CI: '1' }, true)).toBe('off');
    expect(resolveStartupAnimationMode(undefined, { TERM: 'dumb' }, true)).toBe('off');
    expect(resolveStartupAnimationMode(undefined, { NODE_ENV: 'test' }, true)).toBe('off');
    expect(resolveStartupAnimationMode(undefined, { MCP_STARTUP_ANIMATION: 'off' }, true)).toBe('off');
    expect(resolveStartupAnimationMode('on', {}, false)).toBe('on');
    expect(resolveStartupAnimationMode('off', {}, true)).toBe('off');
  });

  it('renders a plain boxed banner with endpoint, clients and version', () => {
    const banner = renderBanner(INFO, false, 80);
    expect(banner).toContain('ACODE MCP SERVER');
    expect(banner).toContain('v0.1.1');
    expect(banner).toContain('http://127.0.0.1:3333/mcp');
    expect(banner).toContain('clients');
    expect(banner).toContain('╭');
    expect(banner).not.toContain('\x1b[');
  });

  it('falls back to a compact banner on narrow terminals', () => {
    const banner = renderBanner(INFO, false, 30);
    expect(banner).toContain('ACODE MCP SERVER');
    expect(banner).toContain('http://127.0.0.1:3333/mcp');
    expect(banner).toContain('1 workspace ·');
    expect(banner).not.toContain('╭');
  });

  it('adds ANSI colors when color output is enabled', () => {
    const banner = renderBanner(INFO, true, 80);
    expect(banner).toContain('\x1b[38;5;51m');
    expect(banner).toContain('\x1b[0m');
  });

  it('shows Linux-style service status and system details in the wide banner', () => {
    const banner = renderBanner(INFO, false, 80);
    expect(banner).toContain('GNU/Linux');
    expect(banner).toContain('active (running)');
    expect(banner).toContain('acode-mcp-server.service');
    expect(banner).toContain('System information as of');
    expect(banner).toContain('Linux 6.1.0 aarch64');
    expect(banner).toContain('web egress');
    expect(banner).toContain('1 target  ·');
    expect(banner).toContain(".--.");
  });

  it('writes nothing when disabled', async () => {
    const { stream, output } = captureStream();
    await playStartupAnimation(INFO, {
      stream,
      env: { MCP_STARTUP_ANIMATION: 'off' },
      isTTY: false
    });
    expect(output()).toBe('');
  });

  it('plays boot steps, progress and the banner when enabled', async () => {
    const { stream, output } = captureStream();
    await playStartupAnimation(INFO, {
      stream,
      env: {},
      isTTY: true,
      mode: 'on',
      stepDelayMs: 0
    });

    const text = output();
    expect(text).toContain('initializing v0.1.1 (development)');
    expect(text).toContain('[  OK  ]');
    expect(text).toContain('loading configuration & secrets');
    expect(text).toContain('starting streamable-http transport');
    expect(text).toContain('ACODE MCP SERVER');
    expect(text).toContain('http://127.0.0.1:3333/mcp');
    expect(text).toContain('\x1b[?25l');
    expect(text).toContain('\x1b[?25h');
  });

  it('stays plain text when forced on outside a TTY', async () => {
    const { stream, output } = captureStream();
    await playStartupAnimation(INFO, {
      stream,
      env: {},
      isTTY: false,
      mode: 'on',
      stepDelayMs: 0
    });

    const text = output();
    expect(text).toContain('[  OK  ]');
    expect(text).toContain('warming up');
    expect(text).toContain('100%');
    expect(text).toContain('ACODE MCP SERVER');
    expect(text).not.toContain('\x1b[');
    expect(text).not.toContain('\r');
  });

  it('renders Ubuntu-style boot targets before the banner', async () => {
    const { stream, output } = captureStream();
    await playStartupAnimation(INFO, {
      stream,
      env: {},
      isTTY: false,
      mode: 'on',
      stepDelayMs: 0
    });

    const text = output();
    expect(text).toContain('loopback-only binding enforced');
    expect(text).toContain('GRUB loading');
    expect(text).toContain("Booting `acode-mcp-server (v0.1.1)'");
    expect(text).toContain('Loading initial ramdisk');
    expect(text).toContain('Reached target Multi-Client Session Hub.');
    expect(text).toContain('Reached target Loopback Network.');
    expect(text).toContain('Started Acode MCP Server.');
    expect(text).toContain('Welcome to acode-mcp-server (Linux 6.1.0 aarch64)');
    expect(text).toContain('permission-gated and audited');
  });

  it('plays a plain power-off sequence when forced on outside a TTY', async () => {
    const { stream, output } = captureStream();
    await playShutdownAnimation(INFO, {
      stream,
      env: {},
      isTTY: false,
      mode: 'on',
      stepDelayMs: 0,
      reason: 'SIGTERM',
      uptimeMs: 125_000
    });

    const text = output();
    expect(text).toContain('shutting down (SIGTERM)');
    expect(text).toContain('[  OK  ]');
    expect(text).toContain('Stopped Acode MCP Server.');
    expect(text).toContain('Stopped target Multi-Client Session Hub.');
    expect(text).toContain('Reached target Shutdown.');
    expect(text).toContain('Reached target Power-Off.');
    expect(text).toContain('system halted');
    expect(text).toContain('uptime 2m 5s');
    expect(text).not.toContain('\x1b[');
    expect(text).not.toContain('\r');
  });

  it('hides and restores the cursor during the shutdown animation', async () => {
    const { stream, output } = captureStream();
    await playShutdownAnimation(INFO, {
      stream,
      env: {},
      isTTY: true,
      mode: 'on',
      stepDelayMs: 0,
      reason: 'SIGINT',
      uptimeMs: 5_000
    });

    const text = output();
    expect(text).toContain('\x1b[?25l');
    expect(text).toContain('\x1b[?25h');
    expect(text).toContain('Stopped Acode MCP Server.');
  });

  it('writes nothing for shutdown when disabled', async () => {
    const { stream, output } = captureStream();
    await playShutdownAnimation(INFO, {
      stream,
      env: { MCP_STARTUP_ANIMATION: 'off' },
      isTTY: true
    });
    expect(output()).toBe('');
  });
});
