import { arch, release, type } from 'node:os';
import { basename, relative } from 'node:path';
import type { AppConfig, SessionSummary } from '../types/index.js';
import type { StoredLogEvent } from './event-store.js';
import type { EventStore } from './event-store.js';
import { categoryColor } from './log-format.js';
import {
  ANSI,
  moveTo,
  refreshTerminalSize,
  TerminalWriter,
  type TerminalCapabilities,
  type TerminalLike
} from './terminal.js';
import {
  createTheme,
  formatClock,
  formatDuration,
  formatUptime,
  padVisible,
  shortSessionId,
  stripAnsi,
  truncateVisible,
  visibleLength,
  type Theme
} from './theme.js';

export type DashboardStatus = 'starting' | 'running' | 'stopping' | 'stopped';

export interface DashboardAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface DashboardData {
  readonly config: AppConfig;
  readonly address: DashboardAddress;
  readonly status: DashboardStatus;
  readonly startedAt: number;
  readonly sessions: readonly SessionSummary[];
}

export interface DashboardRenderOptions {
  readonly events: readonly StoredLogEvent[];
  readonly capabilities: TerminalCapabilities;
  readonly logLines: number;
  readonly now?: number;
  readonly theme?: Theme;
}

const STATUS_COLORS = {
  starting: 'yellow',
  running: 'green',
  stopping: 'orange',
  stopped: 'grey'
} as const;

function fit(line: string, width: number): string {
  const truncated = truncateVisible(line, width);
  // Only close SGR state when styling is actually present; plain frames must
  // stay byte-for-byte free of ANSI for non-colour tests and terminals.
  return truncated.includes('\x1b[') ? `${truncated}\x1b[0m` : truncated;
}

function heading(title: string, width: number, theme: Theme, right = ''): string {
  const label = ` ${title.toUpperCase()} `;
  const rightLabel = right ? ` ${right} ` : '';
  const fill = Math.max(0, width - label.length - rightLabel.length);
  return (
    theme.paint('grey', '─', { dim: true }) +
    theme.paint('cyan', label, { bold: true }) +
    theme.paint('grey', '─'.repeat(fill), { dim: true }) +
    (rightLabel ? theme.paint('grey', rightLabel, { dim: true }) : '')
  );
}

function row(label: string, value: string, theme: Theme, width: number, labelWidth = 10): string {
  const prefix = `  ${theme.paint('cyan', label.padEnd(labelWidth), { dim: true })} `;
  const available = Math.max(0, width - visibleLength(prefix));
  return `${prefix}${truncateVisible(value, available)}`;
}

function joinColumns(
  left: readonly string[],
  right: readonly string[],
  leftWidth: number,
  rightWidth: number,
  theme: Theme
): string[] {
  const rows = Math.max(left.length, right.length);
  const separator = theme.paint('grey', ' │ ', { dim: true });
  const output: string[] = [];
  for (let index = 0; index < rows; index += 1) {
    const leftLine = padVisible(truncateVisible(left[index] ?? '', leftWidth), leftWidth);
    const rightLine = truncateVisible(right[index] ?? '', rightWidth);
    output.push(`${leftLine}${separator}${rightLine}`);
  }
  return output;
}

function displayPath(path: string): string {
  const relativePath = relative(process.cwd(), path);
  if (relativePath && !relativePath.startsWith('..') && relativePath.length <= path.length) {
    return relativePath;
  }
  return basename(path);
}

function statusText(status: DashboardStatus): string {
  switch (status) {
    case 'starting':
      return 'starting';
    case 'running':
      return 'active (running)';
    case 'stopping':
      return 'stopping (graceful shutdown)';
    case 'stopped':
      return 'stopped';
  }
}

function headerLines(
  data: DashboardData,
  width: number,
  now: number,
  theme: Theme
): string[] {
  const status = statusText(data.status);
  const uptime = formatUptime(now - data.startedAt);
  const statusDot = theme.paint(STATUS_COLORS[data.status], '●', { bold: true });

  if (width < 60) {
    return [
      fit(
        `${theme.paint('magenta', '▲', { bold: true })} ${theme.paint('white', 'ACODE MCP SERVER', { bold: true })} ${theme.paint('grey', `v${data.config.serviceVersion}`, { dim: true })}`,
        width
      ),
      fit(
        `${statusDot} ${theme.paint(STATUS_COLORS[data.status], status, { bold: true })} ${theme.paint('grey', `· ${uptime} · pid ${process.pid}`, { dim: true })}`,
        width
      )
    ];
  }

  const inner = width - 2;
  const left = ` ${theme.paint('magenta', '▲', { bold: true })} ${theme.paint('white', 'ACODE MCP SERVER', { bold: true })} `;
  const right = ` ${theme.paint('grey', `v${data.config.serviceVersion} · ${data.config.nodeEnv}`, { dim: true })} `;
  const gap = Math.max(1, inner - visibleLength(left) - visibleLength(right));
  const titleLine = `│${left}${' '.repeat(gap)}${right}│`;

  const secondPlain = ` ${statusDot} ${theme.paint(STATUS_COLORS[data.status], status, { bold: true })}   ${theme.paint('grey', `uptime ${uptime}`, { dim: true })}   ${theme.paint('grey', `pid ${process.pid}`, { dim: true })}   ${theme.paint('grey', `sessions ${data.sessions.length}/${data.config.maxSessions}`, { dim: true })} `;
  const secondLine = `│${padVisible(secondPlain, inner)}│`;
  const border = (text: string): string => theme.paint('cyan', text, { bold: true });

  return [
    fit(border(`╭${'─'.repeat(inner)}╮`), width),
    fit(titleLine, width),
    fit(secondLine, width),
    fit(border(`╰${'─'.repeat(inner)}╯`), width)
  ];
}

function clientRows(data: DashboardData, theme: Theme, width: number): string[] {
  const rows: string[] = [];
  const sessionsByClient = new Map<string, number>();
  for (const session of data.sessions) {
    sessionsByClient.set(session.clientId, (sessionsByClient.get(session.clientId) ?? 0) + 1);
  }

  for (const client of data.config.clients) {
    const active = sessionsByClient.get(client.id) ?? 0;
    const label = `${client.name ?? client.id}`;
    const detail = `${client.permissions.length} perm · ${client.workspaceIds.length} ws · ${active} sess`;
    const prefix = `  ${theme.paint('white', truncateVisible(label, Math.max(8, Math.floor(width / 3))))}`;
    const available = Math.max(0, width - 2 - visibleLength(prefix));
    rows.push(`${prefix} ${theme.paint('grey', truncateVisible(detail, available), { dim: true })}`);
  }

  if (rows.length === 0) {
    rows.push(theme.paint('grey', '  no clients configured', { dim: true }));
  }
  return rows;
}

function sessionRows(data: DashboardData, theme: Theme, width: number, now: number): string[] {
  if (data.sessions.length === 0) {
    return [theme.paint('grey', '  no active sessions', { dim: true })];
  }

  const rows: string[] = [];
  const display = data.sessions.slice(0, 5);
  for (const session of display) {
    const identity = `${session.clientId}/${shortSessionId(session.id)}`;
    const idle = formatDuration(now - session.lastActivityAt) || '0ms';
    const prefix = `  ${theme.paint('blue', truncateVisible(identity, Math.max(10, width - 12)))}`;
    const suffix = theme.paint('grey', `idle ${idle}`, { dim: true });
    rows.push(fit(`${prefix}  ${suffix}`, width));
  }
  if (data.sessions.length > display.length) {
    rows.push(theme.paint('grey', `  +${data.sessions.length - display.length} more`, { dim: true }));
  }
  return rows;
}

function workspaceRows(data: DashboardData, theme: Theme, width: number): string[] {
  const rows = data.config.workspaces.slice(0, 4).map((workspace) => {
    const prefix = `  ${theme.paint('white', workspace.id)} `;
    const available = Math.max(0, width - visibleLength(prefix));
    return `${prefix}${theme.paint('grey', truncateVisible(workspace.path, available), { dim: true })}`;
  });
  if (data.config.workspaces.length > rows.length) {
    rows.push(theme.paint('grey', `  +${data.config.workspaces.length - rows.length} more`, { dim: true }));
  }
  return rows;
}

function webRows(data: DashboardData, theme: Theme, width: number): string[] {
  const targets = data.config.webTargets;
  if (targets.length === 0) {
    return [theme.paint('grey', '  disabled · no authorized targets', { dim: true })];
  }
  const loginTargets = targets.filter((target) => target.login && target.credentials).length;
  const registrationTargets = targets.filter((target) => target.registration).length;
  const targetLabel = targets.length === 1 ? 'target' : 'targets';
  const rows = [
    row(
      'allowlist',
      `${targets.length} ${targetLabel} · ${loginTargets} login-enabled · ${registrationTargets} registration`,
      theme,
      width,
      10
    )
  ];
  for (const target of targets.slice(0, 3)) {
    rows.push(
      `  ${theme.paint('orange', target.id)} ${theme.paint('grey', truncateVisible(target.baseUrl, Math.max(8, width - 4 - target.id.length)), { dim: true })}`
    );
  }
  return rows;
}

function systemRows(data: DashboardData, theme: Theme, width: number, compact: boolean): string[] {
  const kernel = `${type()} ${release()} ${arch()}`;
  const ttlMs = data.config.sessionTtlMs;
  const ttl =
    ttlMs >= 3_600_000
      ? `${Math.round(ttlMs / 3_600_000)}h`
      : ttlMs >= 60_000
        ? `${Math.round(ttlMs / 60_000)}m`
        : `${Math.round(ttlMs / 1000)}s`;
  if (compact) {
    return [
      row('kernel', kernel, theme, width, 8),
      row('node', `${process.version} · pid ${process.pid}`, theme, width, 8),
      row('session', `${data.sessions.length} active / ${data.config.maxSessions} max · ttl ${ttl}`, theme, width, 8)
    ];
  }
  return [
    row('kernel', kernel, theme, width),
    row('node', `${process.version} · pid ${process.pid}`, theme, width),
    row('session', `${data.sessions.length} active / ${data.config.maxSessions} max`, theme, width),
    row('ttl', ttl, theme, width)
  ];
}

function endpointRows(data: DashboardData, theme: Theme, width: number): string[] {
  return [
    `  ${theme.paint('cyan', '→')} ${theme.paint('white', truncateVisible(data.address.url, Math.max(8, width - 4)))}`,
    row('transport', 'streamable-http (stateful)', theme, width),
    row('bound', `${data.address.host}:${data.address.port}`, theme, width)
  ];
}

function activityTitleRight(): string {
  return 'live';
}

function activityRows(
  events: readonly StoredLogEvent[],
  maxRows: number,
  width: number,
  theme: Theme
): string[] {
  if (maxRows <= 0) {
    return [];
  }
  if (events.length === 0) {
    return [theme.paint('grey', '  waiting for activity…', { dim: true })];
  }

  const selected = events.slice(Math.max(0, events.length - maxRows));
  return selected.map((entry) => {
    const event = entry.event;
    const clock = theme.paint('grey', formatClock(event.timestamp));
    const color = categoryColor(event.category);
    const badge = theme.paint(color, event.category.padEnd(6), { bold: true });
    const count = entry.count > 1 ? theme.paint('yellow', ` ×${entry.count}`, { bold: true }) : '';
    const meta = event.meta ? `  ${theme.paint('grey', event.meta, { dim: true })}` : '';
    return fit(` ${clock}  ${badge} ${event.message}${count}${meta}`, width);
  });
}

function footerLine(data: DashboardData, width: number, theme: Theme): string {
  const dot = theme.paint('green', '●', { bold: true });
  const logPath = displayPath(data.config.logFile);
  return fit(
    `${dot} ${theme.paint('white', data.config.serviceName, { bold: true })} ${theme.paint('grey', `v${data.config.serviceVersion} · logs ${logPath} · Ctrl+C to stop`, { dim: true })}`,
    width
  );
}

/**
 * Pure dashboard layout. Every returned line is truncated to the terminal width,
 * so ANSI styling can never wrap and corrupt the frame.
 */
export function renderDashboard(data: DashboardData, options: DashboardRenderOptions): string[] {
  const { capabilities } = options;
  const width = capabilities.columns;
  const height = capabilities.rows;
  const now = options.now ?? Date.now();
  const theme = options.theme ?? createTheme(capabilities.color, capabilities.color256);
  const compact = width < 60 || height < 18;

  const header = headerLines(data, width, now, theme);
  let staticLines: string[];

  if (compact) {
    const clients = data.config.clients.length;
    const workspaces = data.config.workspaces.length;
    const web = data.config.webTargets.length;
    staticLines = [
      ...header,
      fit(
        `  ${theme.paint('grey', `${clients} clients · ${workspaces} ws · ${web} web · ${data.sessions.length} sessions`, { dim: true })}`,
        width
      ),
      fit(
        `  ${theme.paint('cyan', '→')} ${theme.paint('white', truncateVisible(data.address.url, Math.max(8, width - 4)))}`,
        width
      )
    ];
  } else if (width >= 92) {
    const leftWidth = Math.floor((width - 3) / 2);
    const rightWidth = width - 3 - leftWidth;
    const left = [
      heading('system', leftWidth, theme),
      ...systemRows(data, theme, leftWidth, false),
      '',
      heading('endpoint', leftWidth, theme),
      ...endpointRows(data, theme, leftWidth),
      '',
      heading('clients', leftWidth, theme),
      ...clientRows(data, theme, leftWidth)
    ];
    const right = [
      heading('active sessions', rightWidth, theme, `${data.sessions.length}`),
      ...sessionRows(data, theme, rightWidth, now),
      '',
      heading('workspaces', rightWidth, theme, `${data.config.workspaces.length}`),
      ...workspaceRows(data, theme, rightWidth),
      '',
      heading('web egress', rightWidth, theme),
      ...webRows(data, theme, rightWidth)
    ];
    staticLines = [...header, '', ...joinColumns(left, right, leftWidth, rightWidth, theme)];
  } else {
    staticLines = [
      ...header,
      '',
      heading('system', width, theme),
      ...systemRows(data, theme, width, true),
      heading('endpoint', width, theme),
      ...endpointRows(data, theme, width),
      heading('clients & sessions', width, theme),
      ...clientRows(data, theme, width),
      ...sessionRows(data, theme, width, now),
      heading('workspaces & web egress', width, theme),
      ...workspaceRows(data, theme, width),
      ...webRows(data, theme, width)
    ];
  }

  const footer = footerLine(data, width, theme);
  const reservedForChrome = staticLines.length + 2; // activity heading + footer
  const availableRows = Math.max(0, height - reservedForChrome - 1);
  const configuredRows = Math.max(3, options.logLines);
  const visibleRows = Math.min(configuredRows, availableRows);
  const activity = visibleRows > 0
    ? [heading('activity', width, theme, activityTitleRight()), ...activityRows(options.events, visibleRows, width, theme)]
    : [];

  let lines = [...staticLines, '', ...activity, footer];

  if (lines.length > height) {
    const overflow = lines.length - height;
    const staticBudget = Math.max(0, staticLines.length - overflow);
    lines = [...staticLines.slice(0, staticBudget), ...(activity.length > 0 ? ['', ...activity] : []), footer];
  }

  return lines.slice(0, height).map((line) => fit(line, width));
}

export interface DashboardOptions {
  readonly stream: TerminalLike;
  readonly capabilities: TerminalCapabilities;
  readonly eventStore: EventStore;
  readonly getData: () => DashboardData;
  readonly refreshMs: number;
  readonly logLines: number;
  readonly now?: () => number;
  readonly useAlternateScreen?: boolean;
}

/**
 * Incremental dashboard renderer. Only changed rows are rewritten, which keeps
 * CPU/battery use low and avoids full-screen flicker on xterm.js.
 */
export class Dashboard {
  private capabilities: TerminalCapabilities;
  private previousLines: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly writer: TerminalWriter;
  private started = false;
  private readonly onResize = () => this.refresh();
  private readonly onResume = () => {
    // Acode can repaint/reset the terminal after a background/foreground
    // transition. Force a full frame instead of trusting stale rows.
    this.previousLines = [];
    this.renderFrame(true);
  };

  constructor(private readonly options: DashboardOptions) {
    this.capabilities = options.capabilities;
    this.writer = new TerminalWriter(options.stream);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    if (this.capabilities.interactive && this.options.useAlternateScreen !== false) {
      this.writer.enterAlternateScreen();
      this.writer.hideCursor();
    }
    this.renderFrame(true);
    this.timer = setInterval(() => this.renderFrame(false), this.options.refreshMs);
    this.timer.unref?.();
    if (typeof process.on === 'function') {
      process.on('SIGWINCH', this.onResize);
      process.on('SIGCONT', this.onResume);
    }
  }

  refresh(): void {
    if (!this.started) {
      return;
    }
    this.capabilities = refreshTerminalSize(this.capabilities, this.options.stream);
    this.renderFrame(false);
  }

  stop(): void {
    if (!this.started) {
      this.writer.dispose();
      return;
    }
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (typeof process.off === 'function') {
      process.off('SIGWINCH', this.onResize);
      process.off('SIGCONT', this.onResume);
    }
    this.writer.restore();
    // Keep the EPIPE guard installed: the shutdown animation still writes to
    // stdout after the dashboard leaves the alternate screen.
  }

  isActive(): boolean {
    return this.started;
  }

  getCapabilities(): TerminalCapabilities {
    return this.capabilities;
  }

  /** Pure frame generation, exposed for layout tests. */
  renderLines(): string[] {
    return renderDashboard(this.options.getData(), {
      events: this.options.eventStore.snapshot(Math.max(3, this.options.logLines)),
      capabilities: this.capabilities,
      logLines: this.options.logLines,
      ...(this.options.now ? { now: this.options.now() } : {})
    });
  }

  private renderFrame(clear: boolean): void {
    this.capabilities = refreshTerminalSize(this.capabilities, this.options.stream);
    const lines = this.renderLines();
    let output = '';
    if (clear || this.previousLines.length === 0) {
      output += ANSI.home + ANSI.eraseDown;
    }

    const rowCount = Math.max(lines.length, this.previousLines.length);
    for (let index = 0; index < rowCount; index += 1) {
      const next = lines[index];
      if (next === this.previousLines[index] && !clear) {
        continue;
      }
      if (next === undefined) {
        output += `${moveTo(index + 1)}${ANSI.clearLine}`;
      } else {
        output += `${moveTo(index + 1)}${ANSI.clearLine}${next}`;
      }
    }

    this.previousLines = lines;
    this.writer.write(output);
  }
}

export function plainDashboardText(lines: readonly string[]): string {
  return lines.map((line) => stripAnsi(line)).join('\n');
}
