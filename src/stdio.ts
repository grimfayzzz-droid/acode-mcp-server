import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pathToFileURL } from 'node:url';
import { EnvValidationError, loadConfig } from './config/env.js';
import { LIFECYCLE_EVENTS } from './core/monitor.js';
import { createServiceBundle, createToolServices, installAllTools } from './core/services.js';
import type { AuthenticatedClient } from './types/index.js';
import { createLogger } from './utils/logger.js';

/**
 * STDIO MCP entrypoint for OpenCode and Codex. All logs go to stderr so the
 * protocol stream on stdout stays clean. It shares the same registry, tool
 * installer, permission model, audit logger, and execution monitor as HTTP.
 */
export function startStdio(): { close: () => Promise<void> } {
  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel,
    nodeEnv: config.nodeEnv,
    destination: {
      write(chunk: string) {
        try {
          process.stderr.write(chunk);
        } catch {
          // Stderr may be closed; never break the MCP stream.
        }
      }
    }
  });

  const services = createServiceBundle(config, logger);
  const client: AuthenticatedClient = {
    id: config.stdioClientId,
    permissions: config.stdioPermissions,
    workspaceIds: []
  };

  services.monitor.emit({
    type: LIFECYCLE_EVENTS.SYSTEM_INITIALIZING,
    detail: `stdio · ${config.stdioClientId}`
  });

  const handle = serveStdio(() => {
    const server = new McpServer(
      { name: config.serviceName, version: config.serviceVersion },
      { capabilities: { tools: {}, logging: {} } }
    );
    installAllTools(server, createToolServices(services, client));
    return server;
  });

  services.monitor.emit({
    type: LIFECYCLE_EVENTS.SYSTEM_READY,
    detail: 'stdio transport ready'
  });

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      services.monitor.emit({ type: LIFECYCLE_EVENTS.SYSTEM_SHUTDOWN, detail: 'stdio shutdown' });
      services.backgrounds.stopAll();
      services.processes.terminateAll();
      await handle.close().catch(() => undefined);
    })();
    return closing;
  };

  const onSignal = (): void => {
    void close().finally(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  return { close };
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  try {
    startStdio();
  } catch (error) {
    const message = error instanceof EnvValidationError || error instanceof Error ? error.message : String(error);
    process.stderr.write(`[acode-mcp-server] stdio startup failed: ${message}\n`);
    process.exitCode = 1;
  }
}
