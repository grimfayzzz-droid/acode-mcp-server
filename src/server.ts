import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { EnvValidationError, loadConfig } from './config/env.js';
import type { AppConfig, RunningMcpServer } from './types/index.js';
import { playShutdownAnimation, playStartupAnimation, toStartupInfo } from './ui/startup-animation.js';
import { createLogger } from './utils/logger.js';

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function closeHttpServer(httpServer: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!httpServer.listening) {
      resolve();
      return;
    }

    httpServer.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });

    // Force-close idle keep-alive sockets after signalling close so shutdown never hangs.
    httpServer.closeIdleConnections?.();
  });
}

/**
 * Starts the HTTP + MCP server bound exclusively to the configured host/port.
 */
export async function startServer(
  overrideConfig?: AppConfig,
  overrideLogger?: Logger
): Promise<RunningMcpServer> {
  const config = overrideConfig ?? loadConfig();
  const logger = overrideLogger ?? createLogger({ level: config.logLevel, nodeEnv: config.nodeEnv });
  const appContext = createApp(config, logger);

  const httpServer = createServer(appContext.app);
  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 15_000;
  httpServer.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening);
      reject(err);
    };

    const onListening = () => {
      httpServer.off('error', onError);
      resolve();
    };

    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(config.port, config.host);
  });

  const addr = httpServer.address() as AddressInfo | null;
  const boundPort = addr?.port ?? config.port;
  const boundHost = addr?.address ?? config.host;
  const urlHost = formatHostForUrl(boundHost);
  const baseUrl = `http://${urlHost}:${boundPort}`;

  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (reason = 'manual'): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      logger.info({ reason }, 'Initiating graceful shutdown');

      const timeoutHandle = setTimeout(() => {
        logger.warn({ timeoutMs: config.shutdownTimeoutMs }, 'Graceful shutdown timeout reached; closing active connections');
        httpServer.closeAllConnections?.();
      }, config.shutdownTimeoutMs);
      timeoutHandle.unref();

      try {
        await Promise.all([
          appContext.close(),
          closeHttpServer(httpServer)
        ]);
        logger.info({ reason }, 'Graceful shutdown complete');
      } finally {
        clearTimeout(timeoutHandle);
      }
    })();

    return shutdownPromise;
  };

  logger.info(
    {
      host: boundHost,
      port: boundPort,
      endpoint: config.endpoint,
      transport: 'streamable-http',
      clients: config.clients.length,
      workspaces: config.workspaces.map((workspace) => workspace.id)
    },
    'Acode MCP Server listening'
  );

  return {
    config,
    logger,
    httpServer,
    address: {
      host: boundHost,
      port: boundPort,
      url: `${baseUrl}${config.endpoint}`,
      healthUrl: `${baseUrl}/health`
    },
    shutdown
  };
}

/**
 * Registers SIGINT/SIGTERM and fatal error listeners for CLI execution.
 */
export function registerProcessHandlers(
  running: RunningMcpServer,
  processTarget: NodeJS.Process = process
): () => void {
  let exiting = false;
  let requestedExitCode = 0;

  const handleShutdown = (signal: NodeJS.Signals, successExitCode = 0) => {
    if (successExitCode !== 0) requestedExitCode = successExitCode;
    if (exiting) {
      // A fatal error must never be downgraded to a successful process exit,
      // even if a normal signal handler started shutdown first.
      if (requestedExitCode !== 0) processTarget.exitCode = requestedExitCode;
      return;
    }
    exiting = true;

    running
      .shutdown(signal)
      .then(async () => {
        processTarget.exitCode = requestedExitCode;
        if (requestedExitCode === 0 && running.config) {
          try {
            await playShutdownAnimation(toStartupInfo(running.config), {
              reason: signal,
              stepDelayMs: 35
            });
          } catch {
            // Cosmetic only: never let the animation affect shutdown or exit codes.
          }
        }
      })
      .catch((err) => {
        running.logger.error({ err, signal }, 'Error during graceful shutdown');
        processTarget.exitCode = 1;
      });
  };

  const onSigInt = () => handleShutdown('SIGINT');
  const onSigTerm = () => handleShutdown('SIGTERM');

  const onUnhandledRejection = (reason: unknown) => {
    running.logger.fatal({ err: reason }, 'Unhandled promise rejection');
    handleShutdown('SIGTERM', 1);
  };

  const onUncaughtException = (err: Error) => {
    running.logger.fatal({ err }, 'Uncaught exception');
    handleShutdown('SIGTERM', 1);
  };

  processTarget.on('SIGINT', onSigInt);
  processTarget.on('SIGTERM', onSigTerm);
  processTarget.on('unhandledRejection', onUnhandledRejection);
  processTarget.on('uncaughtException', onUncaughtException);

  return () => {
    processTarget.off('SIGINT', onSigInt);
    processTarget.off('SIGTERM', onSigTerm);
    processTarget.off('unhandledRejection', onUnhandledRejection);
    processTarget.off('uncaughtException', onUncaughtException);
  };
}

async function main(): Promise<void> {
  try {
    const config = loadConfig();
    // Cosmetic only; no-op on non-TTY/CI/test so logs and tooling stay clean.
    await playStartupAnimation(toStartupInfo(config));
    const running = await startServer(config);
    registerProcessHandlers(running);
  } catch (err) {
    if (err instanceof EnvValidationError) {
      console.error(`[acode-mcp-server] Configuration error: ${err.message}`);
      process.exit(1);
    }
    console.error('[acode-mcp-server] Failed to start server:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void main();
}
