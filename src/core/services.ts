import type { McpServer } from '@modelcontextprotocol/server';
import type { Logger } from 'pino';
import { AuditLogger } from '../audit/audit-logger.js';
import { ClientRegistry } from '../auth/client-registry.js';
import type { AppConfig, AuthenticatedClient } from '../types/index.js';
import { WebSecurityService } from '../web/security-client.js';
import { WebAccountStore } from '../web/account-store.js';
import { DestinationPolicy } from '../web/destination.js';
import { WorkspaceRegistry } from '../workspace/workspace-service.js';
import { BackgroundProcessRegistry } from './background-processes.js';
import { CommandRunner, ProcessManager } from './command-runner.js';
import { ExecutionMonitor } from './monitor.js';
import { ToolRegistry, installToolMonitoring } from './registry.js';
import { LabStore } from './lab-store.js';
import { SeekerLinkStore } from './seeker-links.js';
import { registerDeveloperTools } from '../tools/developer-tools.js';
import { registerLabTools } from '../tools/lab-tools.js';
import { registerPentestTools } from '../tools/pentest-tools.js';
import { registerSecurityTools } from '../tools/security-tools.js';
import { registerSeekerTools } from '../tools/seeker-tools.js';
import { registerSystemTools } from '../tools/system-tools.js';
import { registerWebDiagnosticsTools } from '../tools/web-diagnostics-tools.js';
import { registerWebTools } from '../tools/web-tools.js';
import { registerWorkspaceTools } from '../tools/workspace-tools.js';

/** Shared services created once per process, independent of any MCP transport. */
export interface ServiceBundle {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly clients: ClientRegistry;
  readonly workspaces: WorkspaceRegistry;
  readonly web: WebSecurityService;
  readonly audit: AuditLogger;
  readonly monitor: ExecutionMonitor;
  readonly registry: ToolRegistry;
  readonly seekerLinks: SeekerLinkStore;
  readonly lab: LabStore;
  readonly processes: ProcessManager;
  readonly backgrounds: BackgroundProcessRegistry;
  readonly destination: DestinationPolicy;
}

/** Per-client view of the shared services, with permission-scoped command execution. */
export interface ToolServices extends ServiceBundle {
  readonly client: AuthenticatedClient;
  readonly commands: CommandRunner;
  readonly background: ReturnType<BackgroundProcessRegistry['create']>;
}

export function createServiceBundle(config: AppConfig, logger: Logger): ServiceBundle {
  return {
    config,
    logger,
    clients: new ClientRegistry(config.clients),
    workspaces: new WorkspaceRegistry(config.workspaces),
    web: new WebSecurityService(config.webTargets, {
      accountStore: new WebAccountStore(config.webAccountsFile)
    }),
    audit: new AuditLogger(logger),
    monitor: new ExecutionMonitor(),
    registry: new ToolRegistry(),
    seekerLinks: new SeekerLinkStore(),
    lab: new LabStore(),
    processes: new ProcessManager(),
    backgrounds: new BackgroundProcessRegistry(),
    destination: new DestinationPolicy({
      allowedHosts: config.webAllowedHosts,
      webTargets: config.webTargets
    })
  };
}

export function createToolServices(bundle: ServiceBundle, client: AuthenticatedClient): ToolServices {
  return {
    ...bundle,
    client,
    commands: new CommandRunner(bundle.workspaces, client, bundle.processes),
    background: bundle.backgrounds.create(bundle.workspaces, client)
  };
}

/**
 * The single tool installation path used by Streamable HTTP and stdio. Adding a
 * tool here makes it available through every transport with the same schema,
 * permissions, audit trail, and lifecycle monitoring.
 */
export function installAllTools(server: McpServer, services: ToolServices): void {
  installToolMonitoring(server, {
    registry: services.registry,
    monitor: services.monitor,
    clientId: services.client.id,
    defaultTimeoutMs: 180_000
  });

  registerWorkspaceTools(server, {
    client: services.client,
    workspaces: services.workspaces,
    audit: services.audit,
    logger: services.logger
  });
  registerWebTools(server, {
    client: services.client,
    web: services.web,
    audit: services.audit,
    logger: services.logger
  });
  registerPentestTools(server, {
    client: services.client,
    audit: services.audit,
    logger: services.logger
  });
  registerDeveloperTools(server, services);
  registerWebDiagnosticsTools(server, services);
  registerSecurityTools(server, services);
  registerSystemTools(server, services);
  registerSeekerTools(server, services);
  registerLabTools(server, services);
}
