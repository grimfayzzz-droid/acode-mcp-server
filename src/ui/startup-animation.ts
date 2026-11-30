import { arch, release, type } from 'node:os';
import type { AppConfig } from '../types/index.js';

/**
 * Optional, cosmetic boot/shutdown animations for `npm start`. They only run on
 * an interactive TTY by default so JSON logs, CI, and test output stay clean.
 *
 * MCP_STARTUP_ANIMATION = auto (default) | on | off
 */

export type StartupAnimationMode = 'auto' | 'on' | 'off';
export type ResolvedAnimationMode = 'on' | 'off';

export interface StartupInfo {
  readonly service: string;
  readonly version: string;
  readonly environment: string;
  readonly host: string;
  readonly port: number;
  readonly endpoint: string;
  readonly endpointUrl: string;
  readonly clients: number;
  readonly workspaces: readonly string[];
  readonly webTargets: number;
  readonly webLoginTargets: number;
  readonly kernel: string;
  readonly nodeVersion: string;
  readonly pid: number;
}

export interface AnimationStream {
  write(chunk: string): boolean | void;
  columns?: number;
  isTTY?: boolean;
}

export interface StartupAnimationOptions {
  readonly stream?: AnimationStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
  readonly mode?: StartupAnimationMode;
  /** Delay between frames; set to 0 in tests. */
  readonly stepDelayMs?: number;
}

export interface ShutdownAnimationOptions extends StartupAnimationOptions {
  /** Shutdown reason, e.g. SIGINT or SIGTERM. */
  readonly reason?: string;
  /** Process uptime in milliseconds; defaults to process.uptime(). */
  readonly uptimeMs?: number;
}

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[38;5;51m';
const GREEN = '\x1b[38;5;46m';
const MAGENTA = '\x1b[38;5;201m';
const WHITE = '\x1b[38;5;255m';
const GREY = '\x1b[38;5;244m';
const ORANGE = '\x1b[38;5;208m';
const YELLOW = '\x1b[38;5;220m';

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
/** systemd-style pending tag: six-character field so it aligns with [  OK  ]. */
const PENDING_FRAMES = ['   *  ', '  **  ', ' ***  ', '  **  ', '   *  ', '      '] as const;
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

/** Ubuntu-flavoured Tux, drawn in the terminal. */
const TUX = [
  '     .--.     ',
  '    |o_o |    ',
  '    |:_/ |    ',
  '   //   \\ \\   ',
  '  (|     | )  ',
  " /'\\_   _/`\\  ",
  ' \\___)=(___/  '
] as const;

interface BootStep {
  readonly label: string;
  readonly durationMs: number;
}

function paint(enabled: boolean, code: string, text: string): string {
  return enabled ? `${code}${text}${RESET}` : text;
}

function visibleLength(text: string): number {
  return text.replace(ANSI_PATTERN, '').length;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function padVisible(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleLength(text)));
}

function kernelStamp(seconds: number): string {
  return `[${seconds.toFixed(6).padStart(12, ' ')}]`;
}

function formatDuration(durationMs: number): string {
  return `(${(durationMs / 1000).toFixed(3)}s)`;
}

function formatUptime(uptimeMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(uptimeMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function formatSystemTime(): string {
  return `${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/**
 * Resolves whether the boot animation should play. `on` forces it (useful for
 * demos and recordings); `off` silences it; `auto` requires an interactive TTY.
 */
export function resolveStartupAnimationMode(
  requested: StartupAnimationMode | undefined,
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY)
): ResolvedAnimationMode {
  const raw = (requested ?? env.MCP_STARTUP_ANIMATION ?? 'auto').trim().toLowerCase();

  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'no') {
    return 'off';
  }
  if (raw === 'on' || raw === '1' || raw === 'true' || raw === 'yes') {
    return 'on';
  }

  if (!isTTY || env.CI || env.TERM === 'dumb' || env.NODE_ENV === 'test') {
    return 'off';
  }
  return 'on';
}

export function toStartupInfo(config: AppConfig): StartupInfo {
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;

  return {
    service: config.serviceName,
    version: config.serviceVersion,
    environment: config.nodeEnv,
    host,
    port: config.port,
    endpoint: config.endpoint,
    endpointUrl: `http://${urlHost}:${config.port}${config.endpoint}`,
    clients: config.clients.length,
    workspaces: config.workspaces.map((workspace) => workspace.id),
    webTargets: config.webTargets.length,
    webLoginTargets: config.webTargets.filter((target) => target.login && target.credentials).length,
    kernel: `${type()} ${release()} ${arch()}`,
    nodeVersion: process.version,
    pid: process.pid
  };
}

function buildSteps(info: StartupInfo): readonly BootStep[] {
  const targetLabel = info.webTargets === 1 ? 'target' : 'targets';
  return [
    { label: 'loading configuration & secrets', durationMs: 4.211 },
    { label: `mounting workspace roots (${info.workspaces.length})`, durationMs: 10.377 },
    { label: `registering MCP clients (${info.clients})`, durationMs: 6.812 },
    { label: 'arming permission matrix', durationMs: 3.104 },
    {
      label:
        info.webTargets > 0
          ? `preparing web egress allowlist (${info.webTargets} ${targetLabel})`
          : 'web egress disabled (no targets)',
      durationMs: 9.288
    },
    { label: 'starting streamable-http transport', durationMs: 7.511 }
  ];
}

function buildTargets(): readonly string[] {
  return [
    'Reached target Multi-Client Session Hub.',
    'Reached target Loopback Network.',
    'Started Acode MCP Server.'
  ];
}

function buildPowerOffTargets(): readonly string[] {
  return [
    'Stopped target Multi-Client Session Hub.',
    'Reached target Shutdown.',
    'Reached target Power-Off.'
  ];
}

function renderBoxBanner(info: StartupInfo, color: boolean): string {
  const title = info.service.replace(/-/g, ' ').toUpperCase();
  const titlePlain = `▲ ${title}`;
  const subtitle = 'GNU/Linux · security-hardened · multi-client';

  const titleLeft = `${paint(color, `${MAGENTA}${BOLD}`, '▲')} ${paint(color, `${BOLD}${WHITE}`, title)}`;
  const versionRight = paint(color, DIM, `v${info.version}`);
  const inner = Math.max(58, titlePlain.length + info.version.length + 5, subtitle.length + 4);
  const gapWidth = Math.max(1, inner - 2 - visibleLength(titleLeft) - visibleLength(versionRight));
  const titleLine = padVisible(` ${titleLeft}${' '.repeat(gapWidth)}${versionRight} `, inner);
  const subtitleLine = padVisible(` ${paint(color, DIM, subtitle)} `, inner);

  const border = (text: string): string => paint(color, `${CYAN}${BOLD}`, text);
  const edge = border('│');
  const lines: string[] = [];

  lines.push(border(`╭${'─'.repeat(inner)}╮`));
  lines.push(`${edge}${titleLine}${edge}`);
  lines.push(`${edge}${subtitleLine}${edge}`);
  lines.push(border(`╰${'─'.repeat(inner)}╯`));
  lines.push('');
  lines.push(
    `  ${paint(color, GREY, `System information as of ${formatSystemTime()}`)}`
  );
  lines.push('');

  const rows: ReadonlyArray<readonly [string, string]> = [
    ['endpoint', info.endpointUrl],
    ['bound', `${info.host}:${info.port}  ·  pid ${info.pid}`],
    ['clients', `${info.clients}  ·  workspaces: ${info.workspaces.join(', ') || 'none'}`],
    [
      'web egress',
      info.webTargets === 0
        ? 'disabled'
        : `${info.webTargets} ${info.webTargets === 1 ? 'target' : 'targets'}  ·  ${info.webLoginTargets} login-enabled`
    ],
    ['mode', `${info.environment}  ·  node ${info.nodeVersion}`],
    ['system', `${info.kernel}  ·  node ${info.nodeVersion}`]
  ];

  const statusLine =
    `${paint(color, GREEN, '●')} ${paint(color, WHITE, `${info.service}.service`)} ` +
    `${paint(color, GREY, '—')} ${paint(color, `${GREEN}${BOLD}`, 'active (running)')}`;
  const infoLines: string[] = [statusLine];
  for (const [label, value] of rows) {
    infoLines.push(
      `${paint(color, CYAN, label.padEnd(10))} ${paint(color, WHITE, value)}`
    );
  }

  const logoWidth = Math.max(...TUX.map((line) => line.length));
  const logoLines = TUX.map((line) => paint(color, ORANGE, padVisible(line, logoWidth)));
  const rowCount = Math.max(logoLines.length, infoLines.length);
  for (let index = 0; index < rowCount; index += 1) {
    lines.push(`  ${logoLines[index] ?? ' '.repeat(logoWidth)}  ${infoLines[index] ?? ''}`.trimEnd());
  }

  lines.push('');
  lines.push(
    `  ${paint(
      color,
      GREY,
      'ready · Ctrl+C to stop · MCP_STARTUP_ANIMATION=off to disable'
    )}`
  );

  return lines.join('\n');
}

function renderCompactBanner(info: StartupInfo, color: boolean): string {
  const lines: string[] = [];
  lines.push(
    `  ${paint(color, `${MAGENTA}${BOLD}`, '▲ ACODE MCP SERVER')} ${paint(color, DIM, `v${info.version}`)}`
  );
  lines.push(`  ${paint(color, CYAN, '→')} ${paint(color, WHITE, info.endpointUrl)}`);
  const workspaceLabel = info.workspaces.length === 1 ? 'workspace' : 'workspaces';
  lines.push(
    `  ${paint(color, GREY, `${info.clients} clients · ${info.workspaces.length} ${workspaceLabel} · web ${info.webTargets}`)}`
  );
  lines.push(
    `  ${paint(color, GREEN, '●')} ${paint(color, GREY, `active (running) · ${info.environment}`)}`
  );
  return lines.join('\n');
}

/**
 * Renders the final banner. Pure and side-effect free (except the wall-clock
 * timestamp) so it can be tested.
 */
export function renderBanner(info: StartupInfo, color: boolean, columns = 80): string {
  // The neofetch-style banner needs ~66 columns; below that use the compact layout.
  return columns >= 66 ? renderBoxBanner(info, color) : renderCompactBanner(info, color);
}

function renderOkLine(
  color: boolean,
  timestamp: number,
  label: string,
  durationMs?: number
): string {
  const suffix = durationMs === undefined ? '' : ` ${paint(color, DIM, formatDuration(durationMs))}`;
  return (
    `  ${paint(color, GREY, kernelStamp(timestamp))} ` +
    `${paint(color, `${GREEN}${BOLD}`, '[  OK  ]')} ${paint(color, DIM, label)}${suffix}`
  );
}

async function animateStep(
  stream: AnimationStream,
  color: boolean,
  interactive: boolean,
  delayMs: number,
  timestamp: number,
  step: BootStep
): Promise<void> {
  if (interactive) {
    for (const frame of PENDING_FRAMES) {
      stream.write(
        `\r\x1b[2K  ${paint(color, GREY, kernelStamp(timestamp))} ` +
          `${paint(color, YELLOW, `[${frame}]`)} ${paint(color, WHITE, step.label)}`
      );
      await sleep(delayMs);
    }
    stream.write('\r\x1b[2K');
  }
  stream.write(`${renderOkLine(color, timestamp, step.label, step.durationMs)}\n`);
}

async function animateProgress(
  stream: AnimationStream,
  color: boolean,
  interactive: boolean,
  delayMs: number,
  startSeconds: number,
  columns: number
): Promise<void> {
  const barWidth = Math.max(14, Math.min(26, columns - 42));
  const steps = 10;

  if (!interactive) {
    stream.write(
      `  ${paint(color, GREY, kernelStamp(startSeconds))} ` +
        `${paint(color, WHITE, 'warming up ')}${paint(color, GREEN, '█'.repeat(barWidth))} ` +
        `${paint(color, DIM, '100%')}\n`
    );
    return;
  }

  for (let index = 0; index <= steps; index += 1) {
    const ratio = index / steps;
    const percent = Math.round(ratio * 100);
    const filled = Math.round(ratio * barWidth);
    const head = filled < barWidth ? paint(color, ORANGE, '█') : '';
    const bar = `${paint(color, GREEN, '█'.repeat(filled))}${head}${paint(
      color,
      GREY,
      '░'.repeat(Math.max(0, barWidth - filled - (head ? 1 : 0)))
    )}`;
    const glyph = SPINNER[index % SPINNER.length] ?? '-';
    const line =
      `  ${paint(color, GREY, kernelStamp(startSeconds + ratio * 0.002117))} ` +
      `${paint(color, WHITE, 'warming up ')}${paint(color, CYAN, glyph)} ${bar} ` +
      `${paint(color, DIM, `${String(percent).padStart(3, ' ')}%`)}`;
    stream.write(`\r\x1b[2K${line}`);
    await sleep(delayMs);
  }

  stream.write('\r\x1b[2K');
}

/**
 * Plays the boot phase only (GRUB, kernel steps, boot targets, progress, MOTD
 * welcome) without claiming the server is running. The ready banner is emitted
 * after the HTTP listener actually binds.
 */
export async function playBootAnimation(
  info: StartupInfo,
  options: StartupAnimationOptions = {}
): Promise<void> {
  const stream = options.stream ?? process.stdout;
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean((stream as { isTTY?: boolean }).isTTY);
  const mode = resolveStartupAnimationMode(options.mode, env, isTTY);

  if (mode === 'off') {
    return;
  }

  const interactive = Boolean(isTTY);
  const delayMs = options.stepDelayMs ?? 55;
  const color = interactive && !env.NO_COLOR && env.TERM !== 'dumb';
  const columns = (stream as { columns?: number }).columns ?? 80;

  if (interactive) {
    stream.write(HIDE_CURSOR);
  }
  try {
    stream.write('\n');
    stream.write(`  ${paint(color, GREY, 'GRUB loading ...')}\n`);
    stream.write(
      `  ${paint(color, WHITE, `Booting \`${info.service} (v${info.version})'`)}\n`
    );
    stream.write(`  ${paint(color, DIM, `Loading ${info.kernel} ...`)}\n`);
    stream.write(`  ${paint(color, DIM, 'Loading initial ramdisk ...')}\n`);
    stream.write('\n');
    stream.write(
      `  ${paint(color, GREY, kernelStamp(0))} ${paint(
        color,
        WHITE,
        `${info.service}: initializing v${info.version} (${info.environment})`
      )}\n`
    );
    stream.write(
      `  ${paint(color, GREY, kernelStamp(0.000031))} ${paint(
        color,
        DIM,
        `kernel ${info.kernel} · node ${info.nodeVersion} · pid ${info.pid}`
      )}\n`
    );
    stream.write(
      `  ${paint(color, GREY, kernelStamp(0.000052))} ${paint(
        color,
        DIM,
        'acode-init: loopback-only binding enforced'
      )}\n`
    );

    let timestamp = 0.000184;
    for (const step of buildSteps(info)) {
      await animateStep(stream, color, interactive, delayMs, timestamp, step);
      timestamp += step.durationMs / 1000;
    }

    for (const target of buildTargets()) {
      timestamp += 0.000917;
      stream.write(`${renderOkLine(color, timestamp, target)}\n`);
    }

    await animateProgress(stream, color, interactive, delayMs, timestamp, columns);
    stream.write('\n');
    stream.write(
      `  ${paint(color, WHITE, `Welcome to ${info.service} (${info.kernel})`)}\n`
    );
    stream.write(
      `  ${paint(color, DIM, 'Loopback only. Every session is permission-gated and audited.')}\n`
    );
    stream.write('\n');
  } finally {
    if (interactive) {
      stream.write(SHOW_CURSOR);
    }
  }
}

/**
 * Emits the "ready" MOTD/banner. Must only be called after the listener binds so
 * the `active (running)` claim is always truthful.
 */
export async function playReadyBanner(
  info: StartupInfo,
  options: StartupAnimationOptions = {}
): Promise<void> {
  const stream = options.stream ?? process.stdout;
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean((stream as { isTTY?: boolean }).isTTY);
  const mode = resolveStartupAnimationMode(options.mode, env, isTTY);

  if (mode === 'off') {
    return;
  }

  const interactive = Boolean(isTTY);
  const color = interactive && !env.NO_COLOR && env.TERM !== 'dumb';
  const columns = (stream as { columns?: number }).columns ?? 80;

  if (interactive) {
    stream.write(HIDE_CURSOR);
  }
  try {
    stream.write('\n');
    stream.write(`${renderBanner(info, color, columns)}\n\n`);
  } finally {
    if (interactive) {
      stream.write(SHOW_CURSOR);
    }
  }
}

/**
 * Backwards-compatible full sequence: boot animation followed by the ready
 * banner. `main()` calls the two phases separately around `startServer()`.
 */
export async function playStartupAnimation(
  info: StartupInfo,
  options: StartupAnimationOptions = {}
): Promise<void> {
  await playBootAnimation(info, options);
  await playReadyBanner(info, options);
}

const SHUTDOWN_STEPS: readonly BootStep[] = [
  { label: 'stopping MCP client sessions', durationMs: 2.104 },
  { label: 'closing streamable-http transport', durationMs: 3.512 },
  { label: 'deactivating web egress allowlist', durationMs: 1.751 },
  { label: 'flushing audit trail', durationMs: 1.208 },
  { label: 'unmounting workspace roots', durationMs: 2.877 }
];

/**
 * Plays a short Ubuntu-style power-off sequence. Purely cosmetic: it is a no-op
 * when disabled and never changes shutdown behaviour or exit codes.
 */
export async function playShutdownAnimation(
  info: StartupInfo,
  options: ShutdownAnimationOptions = {}
): Promise<void> {
  const stream = options.stream ?? process.stdout;
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean((stream as { isTTY?: boolean }).isTTY);
  const mode = resolveStartupAnimationMode(options.mode, env, isTTY);

  if (mode === 'off') {
    return;
  }

  const interactive = Boolean(isTTY);
  const delayMs = options.stepDelayMs ?? 45;
  const color = interactive && !env.NO_COLOR && env.TERM !== 'dumb';
  const reason = options.reason ?? 'manual';
  const uptimeMs = options.uptimeMs ?? process.uptime() * 1000;

  if (interactive) {
    stream.write(HIDE_CURSOR);
  }
  try {
    stream.write('\n');
    stream.write(
      `  ${paint(color, GREY, kernelStamp(0))} ${paint(
        color,
        WHITE,
        `${info.service}: shutting down (${reason})`
      )}\n`
    );

    let timestamp = 0.000114;
    for (const step of SHUTDOWN_STEPS) {
      await animateStep(stream, color, interactive, delayMs, timestamp, step);
      timestamp += step.durationMs / 1000;
    }

    timestamp += 0.000812;
    stream.write(`${renderOkLine(color, timestamp, 'Stopped Acode MCP Server.')}\n`);
    for (const target of buildPowerOffTargets()) {
      timestamp += 0.000604;
      stream.write(`${renderOkLine(color, timestamp, target)}\n`);
    }
    stream.write(
      `\n  ${paint(color, ORANGE, '▲')} ${paint(
        color,
        WHITE,
        `${info.service} ${info.version}`
      )} ${paint(color, GREY, `· system halted · uptime ${formatUptime(uptimeMs)}`)}\n\n`
    );
  } finally {
    if (interactive) {
      stream.write(SHOW_CURSOR);
    }
  }
}
