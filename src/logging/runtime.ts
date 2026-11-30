import { cpus, freemem, totalmem } from 'node:os';
import type { Logger } from 'pino';
import { ExecutionMonitor } from '../core/monitor.js';
import { ToolRegistry } from '../core/registry.js';
import type {
  AppConfig,
  RunningMcpServer,
  RunningServerUi,
  ServerUiStatus
} from '../types/index.js';
import {
  CommandCenter,
  type CommandCenterData,
  type CommandCenterInput,
  type CommandCenterSystem
} from '../ui/command-center.js';
import {
  Dashboard,
  type DashboardData
} from '../ui/dashboard.js';
import { EventStore } from '../ui/event-store.js';
import { formatLogLine } from '../ui/log-format.js';
import { resolveTerminalCapabilities, type TerminalCapabilities, type TerminalLike } from '../ui/terminal.js';
import { createTheme } from '../ui/theme.js';
import { createLogger } from '../utils/logger.js';
import { NdjsonFileSink } from './log-files.js';
import { LogRouter } from './log-router.js';

export type ConsoleMode = 'dashboard' | 'pretty' | 'json';

export interface ServerRuntimeOptions {
  readonly stream?: TerminalLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
  /** Keyboard input for the interactive command center. Defaults to process.stdin. */
  readonly input?: CommandCenterInput;
  /** Disable NDJSON file sinks (used by focused tests). Default: enabled. */
  readonly enableFiles?: boolean;
  readonly now?: () => number;
}

export interface ServerRuntime {
  readonly logger: Logger;
  readonly router: LogRouter;
  readonly dashboard: Dashboard | null;
  readonly commandCenter: CommandCenter | null;
  readonly consoleMode: ConsoleMode;
  readonly ui: RunningServerUi;
  readonly hasDashboard: boolean;
  attach(running: RunningMcpServer): void;
  setStatus(status: ServerUiStatus): void;
  stop(): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Auto mode stays conservative: require a real interactive TTY with a viewport
 * large enough for the two-column layout. `on` still renders the compact layout
 * on narrow terminals, while `off` always falls back to pretty/NDJSON rows.
 */
export function shouldEnableDashboard(
  config: AppConfig,
  capabilities: TerminalCapabilities
): boolean {
  if (!capabilities.interactive || config.tuiMode === 'off') {
    return false;
  }
  if (config.tuiMode === 'on') {
    return true;
  }
  if (config.nodeEnv === 'test' || config.logFormat === 'json') {
    return false;
  }
  return capabilities.columns >= 60 && capabilities.rows >= 18;
}

export function resolveConsoleMode(
  config: AppConfig,
  capabilities: TerminalCapabilities
): ConsoleMode {
  if (shouldEnableDashboard(config, capabilities)) {
    return 'dashboard';
  }
  if (!capabilities.interactive) {
    return 'json';
  }
  return config.logFormat === 'json' ? 'json' : 'pretty';
}

function safeWrite(stream: TerminalLike, text: string): void {
  try {
    stream.write(text);
  } catch {
    // The terminal may already be closed (EPIPE); never crash the server.
  }
}

/** Creates the CLI logger, dashboard, and NDJSON file sinks as one runtime. */
export function createServerRuntime(
  config: AppConfig,
  options: ServerRuntimeOptions = {}
): ServerRuntime {
  const stream = options.stream ?? process.stdout;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const capabilities = resolveTerminalCapabilities({
    stream,
    env,
    ...(options.isTTY !== undefined ? { isTTY: options.isTTY } : {})
  });
  const consoleMode = resolveConsoleMode(config, capabilities);
  const theme = createTheme(capabilities.color, capabilities.color256);
  const eventStore = new EventStore(200, 1500);

  const serverFile = options.enableFiles === false ? undefined : new NdjsonFileSink(config.logFile);
  const auditFile = options.enableFiles === false ? undefined : new NdjsonFileSink(config.auditFile);

  const router = new LogRouter({
    ...(serverFile ? { serverFile } : {}),
    ...(auditFile ? { auditFile } : {}),
    eventSink: (event) => eventStore.add(event),
    consoleSink:
      consoleMode === 'dashboard'
        ? undefined
        : (line, event) => {
            if (consoleMode === 'json' || !event) {
              safeWrite(stream, `${line}\n`);
              return;
            }
            safeWrite(stream, `${formatLogLine(event, theme)}\n`);
          },
    now
  });

  const logger = createLogger({
    level: config.logLevel,
    nodeEnv: config.nodeEnv,
    destination: router
  });

  let status: ServerUiStatus = 'starting';
  let running: RunningMcpServer | null = null;

  const fallbackData = (): DashboardData => ({
    config,
    address: {
      host: config.host,
      port: config.port,
      url: `http://${config.host}:${config.port}${config.endpoint}`
    },
    status,
    startedAt: Date.now(),
    sessions: []
  });

  const dashboard =
    consoleMode === 'dashboard'
      ? new Dashboard({
          stream,
          capabilities,
          eventStore,
          getData: () =>
            running
              ? {
                  config: running.config,
                  address: running.address,
                  status,
                  startedAt: running.startedAt,
                  sessions: running.getSessionSnapshot()
                }
              : fallbackData(),
          refreshMs: config.tuiRefreshMs,
          logLines: config.tuiLogLines,
          now
        })
      : null;

  const fallbackMonitor = new ExecutionMonitor();
  const fallbackRegistry = new ToolRegistry();

  const systemSnapshot = (activeConfig: AppConfig): CommandCenterSystem => {
    const usage = process.memoryUsage();
    const hosts = new Set(activeConfig.webAllowedHosts);
    for (const target of activeConfig.webTargets) {
      try {
        hosts.add(new URL(target.baseUrl).hostname);
      } catch {
        // Invalid target hosts are reported by config validation, not here.
      }
    }
    return {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      kernel: process.release?.name ?? 'unknown',
      pid: process.pid,
      processUptimeSeconds: Math.floor(process.uptime()),
      cpuCount: cpus().length,
      rssBytes: usage.rss,
      heapUsedBytes: usage.heapUsed,
      heapTotalBytes: usage.heapTotal,
      freeBytes: freemem(),
      totalBytes: totalmem(),
      authorizedHosts: Array.from(hosts).sort(),
      maxSessions: activeConfig.maxSessions,
      sessionTtlMs: activeConfig.sessionTtlMs,
      requestSizeLimitBytes: activeConfig.requestSizeLimitBytes,
      logFile: activeConfig.logFile
    };
  };

  const commandCenterData = (): CommandCenterData => {
    const activeConfig = running?.config ?? config;
    return {
      config: activeConfig,
      address: running?.address ?? fallbackData().address,
      status,
      startedAt: running?.startedAt ?? Date.now(),
      sessions: running?.getSessionSnapshot() ?? [],
      monitor: running?.monitor?.snapshot() ?? fallbackMonitor.snapshot(),
      tools: running?.registry?.list() ?? fallbackRegistry.list(),
      activity: eventStore.snapshot(Math.max(3, config.tuiLogLines)),
      system: systemSnapshot(activeConfig)
    };
  };

  const commandCenter =
    consoleMode === 'dashboard'
      ? new CommandCenter({
          stream,
          ...(options.input ?? (process.stdin?.isTTY ? { input: process.stdin as CommandCenterInput } : {})),
          capabilities,
          getData: commandCenterData,
          refreshMs: config.tuiRefreshMs,
          logLines: config.tuiLogLines,
          now,
          onQuit: () => {
            void running?.shutdown('tui_quit');
          }
        })
      : null;

  // Keep the Dashboard object available for compatibility/tests; its refresh
  // delegates to the interactive command center when the TUI is active.
  if (dashboard && commandCenter) {
    dashboard.refresh = () => commandCenter.refresh();
  }

  let stopped = false;
  let exitGuardInstalled = false;

  const runtime: ServerRuntime = {
    logger,
    router,
    dashboard,
    commandCenter,
    consoleMode,
    hasDashboard: dashboard !== null,
    ui: {
      setStatus(next) {
        runtime.setStatus(next);
      },
      stop() {
        return runtime.stop();
      }
    },
    attach(server) {
      running = server;
      if (status !== 'starting') {
        return;
      }
      runtime.setStatus('running');
      commandCenter?.start();
    },
    setStatus(next) {
      status = next;
      if (commandCenter?.isActive()) {
        commandCenter.refresh();
      } else if (dashboard?.isActive()) {
        dashboard.refresh();
      }
    },
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      status = 'stopped';
      commandCenter?.stop();
      dashboard?.stop();
      if (exitGuardInstalled) {
        process.off('exit', onExit);
        exitGuardInstalled = false;
      }
      await router.flush();
    },
    async flush() {
      await router.flush();
    }
  };

  // Last-resort restoration if the process exits outside the normal handler.
  const onExit = () => {
    commandCenter?.stop();
    dashboard?.stop();
  };
  if (typeof process.once === 'function') {
    process.once('exit', onExit);
    exitGuardInstalled = true;
  }

  return runtime;
}
