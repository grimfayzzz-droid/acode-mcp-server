import type { AppConfig, SessionSummary } from '../types/index.js';
import type { MonitorSnapshot, OperationSnapshot } from '../core/monitor.js';
import type { ToolDescriptor } from '../core/registry.js';
import type { StoredLogEvent } from './event-store.js';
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

export type CommandCenterView = 'overview' | 'tools' | 'operations' | 'events' | 'system';

export const COMMAND_CENTER_VIEWS: readonly CommandCenterView[] = [
  'overview',
  'tools',
  'operations',
  'events',
  'system'
];

export interface CommandCenterAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly healthUrl?: string;
}

export interface CommandCenterSystem {
  readonly node: string;
  readonly v8: string;
  readonly platform: string;
  readonly arch: string;
  readonly kernel: string;
  readonly pid: number;
  readonly processUptimeSeconds: number;
  readonly cpuCount: number;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly heapTotalBytes: number;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly authorizedHosts: readonly string[];
  readonly maxSessions: number;
  readonly sessionTtlMs: number;
  readonly requestSizeLimitBytes: number;
  readonly logFile: string;
}

export interface CommandCenterData {
  readonly config: AppConfig;
  readonly address: CommandCenterAddress;
  readonly status: 'starting' | 'running' | 'stopping' | 'stopped';
  readonly startedAt: number;
  readonly sessions: readonly SessionSummary[];
  readonly monitor: MonitorSnapshot;
  readonly tools: readonly ToolDescriptor[];
  readonly activity: readonly StoredLogEvent[];
  readonly system: CommandCenterSystem;
}

export interface CommandCenterRenderOptions {
  readonly capabilities: TerminalCapabilities;
  readonly logLines: number;
  readonly view?: CommandCenterView;
  readonly selectedIndex?: number;
  readonly now?: number;
  readonly theme?: Theme;
}

export interface CommandCenterInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  setEncoding?(encoding: string): unknown;
  resume?(): unknown;
  pause?(): unknown;
  on?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

export interface CommandCenterOptions {
  readonly stream: TerminalLike;
  readonly input?: CommandCenterInput;
  readonly capabilities: TerminalCapabilities;
  readonly getData: () => CommandCenterData;
  readonly refreshMs: number;
  readonly logLines: number;
  readonly now?: () => number;
  readonly useAlternateScreen?: boolean;
  readonly onQuit?: () => void;
}

const STATUS_COLORS = {
  starting: 'yellow',
  running: 'green',
  stopping: 'orange',
  stopped: 'grey'
} as const;

function fit(line: string, width: number): string {
  const truncated = truncateVisible(line, width);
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

function row(label: string, value: string, theme: Theme, width: number, labelWidth = 11): string {
  const prefix = `  ${theme.paint('cyan', label.padEnd(labelWidth), { dim: true })} `;
  const available = Math.max(0, width - visibleLength(prefix));
  return `${prefix}${truncateVisible(value, available)}`;
}

function marker(index: number, selected: number, theme: Theme): string {
  return index === selected
    ? ` ${theme.paint('green', '>', { bold: true })} `
    : '   ';
}

function statusText(status: CommandCenterData['status']): string {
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

function bytes(value: number): string {
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function headerLines(data: CommandCenterData, width: number, now: number, theme: Theme): string[] {
  const status = statusText(data.status);
  const uptime = formatUptime(now - data.startedAt);
  const dot = theme.paint(STATUS_COLORS[data.status], '●', { bold: true });
  const title = `${theme.paint('magenta', '▲', { bold: true })} ${theme.paint('white', 'ACODE MCP SERVER · COMMAND CENTER', { bold: true })}`;
  const meta = theme.paint('grey', `v${data.config.serviceVersion} · ${data.config.nodeEnv}`, { dim: true });
  const first = `${title} ${meta}`;
  const second = `${dot} ${theme.paint(STATUS_COLORS[data.status], status, { bold: true })} ${theme.paint('grey', `· uptime ${uptime} · pid ${data.system.pid} · sessions ${data.sessions.length}/${data.config.maxSessions}`, { dim: true })}`;

  if (width < 60) {
    return [fit(first, width), fit(second, width)];
  }

  const inner = width - 2;
  const left = ` ${title} `;
  const gap = Math.max(1, inner - visibleLength(left) - visibleLength(meta) - 2);
  return [
    fit(theme.paint('cyan', `╭${'─'.repeat(inner)}╮`, { bold: true }), width),
    fit(`│${left}${' '.repeat(gap)}${meta} │`, width),
    fit(`│${padVisible(` ${second} `, inner)}│`, width),
    fit(theme.paint('cyan', `╰${'─'.repeat(inner)}╯`, { bold: true }), width)
  ];
}

function navigationLine(view: CommandCenterView, theme: Theme, width: number): string {
  const labels = COMMAND_CENTER_VIEWS.map((name, index) => {
    const label = `${index + 1}:${name.toUpperCase()}`;
    return name === view
      ? theme.paint('cyan', `[${label}]`, { bold: true })
      : theme.paint('grey', ` ${label} `, { dim: true });
  });
  return fit(` ${labels.join(' ')} `, width);
}

function footerLine(data: CommandCenterData, theme: Theme, width: number): string {
  const dot = theme.paint('green', '●', { bold: true });
  return fit(
    `${dot} ${theme.paint('white', data.config.serviceName, { bold: true })} ${theme.paint('grey', `←/→ or 1-5 view · ↑/↓ select · r refresh · q quit · Ctrl+C stop · logs ${data.config.logFile}`, { dim: true })}`,
    width
  );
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
    output.push(`${leftLine}${separator}${truncateVisible(right[index] ?? '', rightWidth)}`);
  }
  return output;
}

function overviewRows(data: CommandCenterData, width: number, theme: Theme, logLines: number): string[] {
  const clientRows = data.config.clients.slice(0, 12).map((client, index) => {
    const sessions = data.sessions.filter((session) => session.clientId === client.id).length;
    return `${marker(index, -1, theme)}${truncateVisible(`${client.name ?? client.id} · ${client.permissions.length} perm · ${sessions} sess`, width - 5)}`;
  });
  if (clientRows.length === 0) clientRows.push('  no clients configured');

  const sessionRows = data.sessions.slice(0, 12).map((session, index) => {
    const now = Date.now();
    const idle = formatDuration(now - session.lastActivityAt) || '0ms';
    return `${marker(index, -1, theme)}${truncateVisible(`${session.clientId}/${shortSessionId(session.id)} · idle ${idle}`, width - 5)}`;
  });
  if (sessionRows.length === 0) sessionRows.push('  no active sessions');

  const activity = data.activity.slice(Math.max(0, data.activity.length - Math.max(1, logLines))).map((entry) => {
    const event = entry.event;
    const color = categoryColor(event.category);
    const count = entry.count > 1 ? ` ×${entry.count}` : '';
    const meta = event.meta ? `  ${event.meta}` : '';
    return ` ${formatClock(event.timestamp)}  ${theme.paint(color, event.category.padEnd(6), { bold: true })} ${event.message}${count}${meta}`;
  });
  if (activity.length === 0) activity.push('  waiting for activity…');

  const left = [
    heading('endpoint', width, theme),
    row('url', data.address.url, theme, width, 8),
    row('transport', 'streamable-http + stdio', theme, width, 8),
    row('bound', `${data.address.host}:${data.address.port}`, theme, width, 8),
    '',
    heading('clients', width, theme, `${data.config.clients.length}`),
    ...clientRows,
    '',
    heading('web egress', width, theme),
    row('allowlist', `${data.system.authorizedHosts.length} authorized host(s)`, theme, width, 8)
  ];
  const right = [
    heading('active sessions', width, theme, `${data.sessions.length}`),
    ...sessionRows,
    '',
    heading('activity', width, theme, 'live'),
    ...activity
  ];

  if (width >= 92) {
    const leftWidth = Math.floor((width - 3) / 2);
    const rightWidth = width - 3 - leftWidth;
    return joinColumns(
      [...left].map((line) => truncateVisible(line, leftWidth)),
      [...right].map((line) => truncateVisible(line, rightWidth)),
      leftWidth,
      rightWidth,
      theme
    );
  }
  return [...left, '', ...right];
}

function toolsRows(data: CommandCenterData, selected: number, theme: Theme): string[] {
  const counts = new Map<string, number>();
  for (const tool of data.tools) counts.set(tool.category, (counts.get(tool.category) ?? 0) + 1);
  const categories = Array.from(counts.entries())
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([category, count]) => `${category}:${count}`)
    .join(' · ') || 'none';

  const rows = [
    row('registered', `${data.tools.length} tools · ${categories}`, theme, 120, 11),
    '',
    heading('tool registry', 120, theme, `${data.tools.length}`)
  ];
  if (data.tools.length === 0) {
    rows.push('  no tools registered for this process');
    return rows;
  }
  for (let index = 0; index < data.tools.length; index += 1) {
    const tool = data.tools[index]!;
    const permission = tool.permission ?? '-';
    const confirmation = tool.requiresConfirmation ? ' !confirm' : '';
    rows.push(`${marker(index, selected, theme)}${tool.name.padEnd(24)} ${theme.paint('grey', tool.category.padEnd(10), { dim: true })} ${theme.paint('blue', permission)}${confirmation}`);
  }
  return rows;
}

function operationDetail(operation: OperationSnapshot | undefined, theme: Theme): string {
  if (!operation) return theme.paint('grey', '  no operation selected', { dim: true });
  const bits = [
    `id ${shortSessionId(operation.operationId)}`,
    `status ${operation.status}`,
    operation.durationMs !== undefined ? `duration ${formatDuration(operation.durationMs)}` : 'running',
    ...(operation.errorCode ? [`error ${operation.errorCode}`] : []),
    ...(operation.detail ? [operation.detail] : [])
  ];
  return `  ${theme.paint('white', operation.tool, { bold: true })} · ${theme.paint('grey', bits.join(' · '), { dim: true })}`;
}

function operationRows(data: CommandCenterData, selected: number, theme: Theme): string[] {
  const operations = [...data.monitor.active, ...data.monitor.recent];
  const rows = [
    heading('active', 120, theme, `${data.monitor.active.length}`),
    ...(data.monitor.active.length === 0 ? ['  none'] : data.monitor.active.map((operation, index) =>
      `${marker(index, selected, theme)}${operation.tool.padEnd(24)} ${theme.paint('yellow', operation.status.padEnd(9))} ${theme.paint('grey', operation.clientId, { dim: true })}`
    )),
    '',
    heading('recent', 120, theme, `${data.monitor.recent.length}`),
    ...(data.monitor.recent.length === 0 ? ['  none'] : data.monitor.recent.map((operation, index) => {
      const position = data.monitor.active.length + index;
      const color = operation.status === 'failed' ? 'red' : 'green';
      return `${marker(position, selected, theme)}${operation.tool.padEnd(24)} ${theme.paint(color, operation.status.padEnd(9))} ${theme.paint('grey', `${operation.durationMs ?? 0}ms · ${operation.clientId}`, { dim: true })}`;
    })),
    '',
    operationDetail(operations[selected], theme)
  ];
  return rows;
}

function eventRows(data: CommandCenterData, selected: number, theme: Theme): string[] {
  const events = data.monitor.events.slice(-200).reverse();
  const rows = [
    row('counters', Object.entries(data.monitor.counters).map(([key, value]) => `${key}=${value}`).join(' · ') || 'none', theme, 120, 9),
    '',
    heading('lifecycle events', 120, theme, `${events.length}`)
  ];
  if (events.length === 0) {
    rows.push('  waiting for lifecycle events…');
    return rows;
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const color = event.type.includes('FAILED') ? 'red' : event.type.includes('COMPLETED') ? 'green' : 'cyan';
    const identity = event.tool ?? event.type;
    const duration = event.durationMs !== undefined ? ` ${formatDuration(event.durationMs)}` : '';
    rows.push(`${marker(index, selected, theme)}${formatClock(event.timestamp)} ${theme.paint(color, event.type.padEnd(20), { bold: true })} ${identity.padEnd(22)} ${theme.paint('grey', `${event.clientId ?? ''}${duration} ${event.detail ?? ''}`, { dim: true })}`);
  }
  return rows;
}

function systemRows(data: CommandCenterData, theme: Theme): string[] {
  const system = data.system;
  return [
    heading('runtime', 120, theme),
    row('node', `${system.node} · v8 ${system.v8}`, theme, 120, 9),
    row('system', `${system.platform} ${system.arch} ${system.kernel}`, theme, 120, 9),
    row('process', `pid ${system.pid} · uptime ${system.processUptimeSeconds}s · ${system.cpuCount} cpus`, theme, 120, 9),
    '',
    heading('memory', 120, theme),
    row('rss', bytes(system.rssBytes), theme, 120, 9),
    row('heap', `${bytes(system.heapUsedBytes)} / ${bytes(system.heapTotalBytes)}`, theme, 120, 9),
    row('host', `${bytes(system.freeBytes)} free / ${bytes(system.totalBytes)}`, theme, 120, 9),
    '',
    heading('services', 120, theme),
    row('tools', `${data.tools.length} registered · ${data.monitor.active.length} active operations`, theme, 120, 9),
    row('destinations', system.authorizedHosts.length ? system.authorizedHosts.slice(0, 6).join(', ') : 'none configured', theme, 120, 9),
    row('sessions', `${data.sessions.length} active · ttl ${Math.round(system.sessionTtlMs / 1000)}s · max ${system.maxSessions}`, theme, 120, 9),
    row('request', `${bytes(system.requestSizeLimitBytes)} body limit`, theme, 120, 9),
    row('logs', system.logFile, theme, 120, 9)
  ];
}

/** Pure frame generation for tests and incremental rendering. */
export function renderCommandCenter(data: CommandCenterData, options: CommandCenterRenderOptions): string[] {
  const { capabilities } = options;
  const width = capabilities.columns;
  const height = capabilities.rows;
  const now = options.now ?? Date.now();
  const theme = options.theme ?? createTheme(capabilities.color, capabilities.color256);
  const view = options.view ?? 'overview';
  const selected = Math.max(0, options.selectedIndex ?? 0);

  const header = headerLines(data, width, now, theme);
  const nav = navigationLine(view, theme, width);
  const footer = footerLine(data, theme, width);
  const chrome = header.length + 2;
  const bodyBudget = Math.max(0, height - chrome);
  const rows = view === 'overview'
    ? overviewRows(data, width, theme, options.logLines)
    : view === 'tools'
      ? toolsRows(data, selected, theme)
      : view === 'operations'
        ? operationRows(data, selected, theme)
        : view === 'events'
          ? eventRows(data, selected, theme)
          : systemRows(data, theme);

  const body = rows.slice(0, bodyBudget).map((line) => fit(line, width));
  return [...header, nav, ...body, footer]
    .slice(0, height)
    .map((line) => fit(line, width));
}

/**
 * Interactive terminal front-end for the real tool registry, execution
 * monitor, sessions, and configuration. It never invents activity and never
 * writes to stdout unless started by the HTTP CLI entrypoint (stdio MCP uses a
 * completely separate path).
 */
export class CommandCenter {
  private capabilities: TerminalCapabilities;
  private previousLines: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly writer: TerminalWriter;
  private started = false;
  private view: CommandCenterView = 'overview';
  private selectedIndex = 0;
  private inputAttached = false;
  private readonly onResize = () => this.refresh();
  private readonly onResume = () => {
    this.previousLines = [];
    this.renderFrame(true);
  };
  private readonly onData = (chunk: Buffer | string): void => {
    this.handleInput(chunk.toString('utf8'));
  };

  constructor(private readonly options: CommandCenterOptions) {
    this.capabilities = options.capabilities;
    this.writer = new TerminalWriter(options.stream);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.capabilities.interactive && this.options.useAlternateScreen !== false) {
      this.writer.enterAlternateScreen();
      this.writer.hideCursor();
    }
    this.attachInput();
    this.renderFrame(true);
    this.timer = setInterval(() => this.renderFrame(false), this.options.refreshMs);
    this.timer.unref?.();
    if (typeof process.on === 'function') {
      process.on('SIGWINCH', this.onResize);
      process.on('SIGCONT', this.onResume);
    }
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
    this.detachInput();
    if (typeof process.off === 'function') {
      process.off('SIGWINCH', this.onResize);
      process.off('SIGCONT', this.onResume);
    }
    this.writer.restore();
  }

  refresh(): void {
    if (!this.started) return;
    this.capabilities = refreshTerminalSize(this.capabilities, this.options.stream);
    this.renderFrame(false);
  }

  isActive(): boolean {
    return this.started;
  }

  getView(): CommandCenterView {
    return this.view;
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  /** Exposed for tests and custom frontends; returns true when a key was consumed. */
  press(key: string): boolean {
    if (key === '\t' || key === '\x1b[C' || key.toLowerCase() === 'right') {
      this.cycleView(1);
      return true;
    }
    if (key === '\x1b[D' || key.toLowerCase() === 'left') {
      this.cycleView(-1);
      return true;
    }
    if (key === '\x1b[A' || key.toLowerCase() === 'up') {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.refresh();
      return true;
    }
    if (key === '\x1b[B' || key.toLowerCase() === 'down') {
      this.selectedIndex += 1;
      this.refresh();
      return true;
    }
    if (/^[1-5]$/.test(key)) {
      const index = Number(key) - 1;
      this.view = COMMAND_CENTER_VIEWS[index] ?? this.view;
      this.selectedIndex = 0;
      this.refresh();
      return true;
    }
    if (key === 'r' || key === 'R') {
      this.refresh();
      return true;
    }
    if (key === 'q' || key === 'Q') {
      this.options.onQuit?.();
      return true;
    }
    return false;
  }

  handleInput(text: string): void {
    let rest = text;
    while (rest.length > 0) {
      if (rest.startsWith('\x1b[')) {
        const sequence = rest.slice(0, 3);
        this.press(sequence);
        rest = rest.slice(3);
        continue;
      }
      this.press(rest[0] ?? '');
      rest = rest.slice(1);
    }
  }

  /** Pure frame generation, using current navigation state. */
  renderLines(): string[] {
    return renderCommandCenter(this.options.getData(), {
      capabilities: this.capabilities,
      logLines: this.options.logLines,
      view: this.view,
      selectedIndex: this.selectedIndex,
      ...(this.options.now ? { now: this.options.now() } : {})
    });
  }

  private cycleView(direction: number): void {
    const current = COMMAND_CENTER_VIEWS.indexOf(this.view);
    const next = (current + direction + COMMAND_CENTER_VIEWS.length) % COMMAND_CENTER_VIEWS.length;
    this.view = COMMAND_CENTER_VIEWS[next] ?? 'overview';
    this.selectedIndex = 0;
    this.refresh();
  }

  private attachInput(): void {
    const input = this.options.input;
    if (!input?.isTTY || this.inputAttached) return;
    try {
      input.setRawMode?.(true);
      input.setEncoding?.('utf8');
      input.resume?.();
      input.on?.('data', this.onData);
      this.inputAttached = true;
    } catch {
      // Some terminals deny raw mode; view keys still work via press().
    }
  }

  private detachInput(): void {
    const input = this.options.input;
    if (!input || !this.inputAttached) return;
    this.inputAttached = false;
    try {
      input.off?.('data', this.onData);
      input.pause?.();
      input.setRawMode?.(false);
    } catch {
      // Terminal restoration must never fail shutdown.
    }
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
      if (next === this.previousLines[index] && !clear) continue;
      output += `${moveTo(index + 1)}${ANSI.clearLine}${next ?? ''}`;
    }
    this.previousLines = lines;
    this.writer.write(output);
  }
}

export function plainCommandCenterText(lines: readonly string[]): string {
  return lines.map((line) => stripAnsi(line)).join('\n');
}
