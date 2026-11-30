import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { arch, cpus, freemem, platform, release, totalmem, type CpuInfo } from 'node:os';
import { basename } from 'node:path';
import { z } from 'zod';
import { findBinary } from '../core/command-runner.js';
import type { ToolServices } from '../core/services.js';
import { WebDiagnostics } from '../web/web-diagnostics.js';
import { WorkspaceError, WorkspaceService } from '../workspace/workspace-service.js';
import { audited } from './tool-helpers.js';

const workspaceArg = z.string().min(1).max(128);

function cpuSummary(cpu: CpuInfo): Record<string, unknown> {
  return {
    model: cpu.model,
    speedMHz: cpu.speed
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
}

/**
 * Read-only system diagnostics. Every value comes from the live Node process,
 * the configured services, or a bounded local file read. These tools never
 * execute arbitrary commands or contact undeclared network destinations.
 */
export function registerSystemTools(server: McpServer, runtime: ToolServices): readonly string[] {
  if (!runtime.client.permissions.includes('system.inspect')) return [];
  const registered: string[] = [];
  const web = new WebDiagnostics(runtime.destination);

  const add = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodType,
    handler: (args: Record<string, unknown>, context: ServerContext) => Promise<unknown>
  ): void => {
    server.registerTool(
      name,
      { title, description, inputSchema, _meta: { category: 'system', permission: 'system.inspect' } } as never,
      handler as never
    );
    registered.push(name);
  };

  const audit = (context: ServerContext, operation: string) => ({
    client: runtime.client,
    audit: runtime.audit,
    context,
    operation
  });

  const runtimeInfo = async () => ({
    node: process.version,
    nodeMajor: Number(process.versions.node.split('.')[0]),
    v8: process.versions.v8,
    openssl: process.versions.openssl ?? 'not-reported',
    platform: platform(),
    arch: arch(),
    kernel: release(),
    pid: process.pid,
    processUptimeSeconds: Math.floor(process.uptime()),
    cpuCount: cpus().length,
    cpus: cpus().slice(0, 4).map(cpuSummary),
    service: {
      name: runtime.config.serviceName,
      version: runtime.config.serviceVersion,
      environment: runtime.config.nodeEnv,
      endpoint: runtime.config.endpoint,
      host: runtime.config.host,
      port: runtime.config.port,
      logLevel: runtime.config.logLevel,
      tuiMode: runtime.config.tuiMode
    }
  });

  const memoryInfo = () => {
    const usage = process.memoryUsage();
    return {
      process: {
        rssBytes: usage.rss,
        heapUsedBytes: usage.heapUsed,
        heapTotalBytes: usage.heapTotal,
        heapLimitBytes: (usage as { heapLimit?: number }).heapLimit ?? null,
        externalBytes: usage.external,
        arrayBuffersBytes: usage.arrayBuffers
      },
      host: {
        totalBytes: totalmem(),
        freeBytes: freemem()
      }
    };
  };

  const toolAvailability = async () => {
    const names = ['git', 'npm', 'bun', 'node', 'tsc', 'vitest'] as const;
    const result: Record<string, string | null> = {};
    await Promise.all(names.map(async (name) => {
      result[name] = (await findBinary(name)) ?? null;
    }));
    return {
      allowlistedBinaries: result,
      available: names.filter((name) => result[name] !== null),
      unavailable: names.filter((name) => result[name] === null)
    };
  };

  const processInfo = () => ({
    foregroundCommands: {
      active: runtime.processes.size,
      pids: runtime.processes.pids()
    },
    backgroundProcesses: runtime.background.list(),
    note: 'Only processes managed by this server are reported.'
  });

  const workspaceInfo = () => {
    const allowed = runtime.client.workspaceIds;
    return {
      authorized: runtime.workspaces
        .list()
        .filter((workspace) => allowed.length === 0 || allowed.includes(workspace.id))
        .map((workspace) => ({ id: workspace.id, name: basename(workspace.rootPath) })),
      totalConfigured: runtime.workspaces.list().length,
      scope: allowed.length === 0 ? 'all' : allowed
    };
  };

  const healthInfo = (now = Date.now()) => {
    const snapshot = runtime.monitor.snapshot();
    return {
      status: 'ok',
      service: runtime.config.serviceName,
      version: runtime.config.serviceVersion,
      transport: 'streamable-http-and-stdio',
      endpoint: runtime.config.endpoint,
      registeredTools: runtime.registry.size,
      activeOperations: snapshot.active.length,
      counters: snapshot.counters,
      config: {
        maxSessions: runtime.config.maxSessions,
        sessionTtlMs: runtime.config.sessionTtlMs,
        requestSizeLimitBytes: runtime.config.requestSizeLimitBytes
      },
      timestamp: new Date(now).toISOString()
    };
  };

  const dependencyInfo = async (workspace: string) => {
    const files = new WorkspaceService(runtime.workspaces, runtime.client);
    let packageJson: Record<string, unknown>;
    try {
      packageJson = JSON.parse((await files.readTextFile(workspace, 'package.json', 2 * 1024 * 1024)).content) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'path_not_found') {
        return { workspace, packageJson: false, declared: 0, installed: 0, missing: 0, lockfiles: [] };
      }
      throw error;
    }

    const declared = {
      ...(packageJson.dependencies as Record<string, string> | undefined),
      ...(packageJson.devDependencies as Record<string, string> | undefined)
    };
    const names = Object.keys(declared).slice(0, 100);
    const missing: string[] = [];
    let installed = 0;
    await Promise.all(names.map(async (name) => {
      try {
        const raw = (await files.readTextFile(workspace, `node_modules/${name}/package.json`, 128 * 1024)).content;
        const parsed = JSON.parse(raw) as { version?: string };
        if (typeof parsed.version === 'string') installed += 1;
        else missing.push(name);
      } catch {
        missing.push(name);
      }
    }));

    const entries = (await files.listFiles(workspace, '', 300)).entries.map((entry) => entry.name);
    const lockfiles = entries.filter((name) =>
      ['package-lock.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock'].includes(name)
    );
    return {
      workspace,
      packageJson: true,
      declared: names.length,
      installed,
      missing: missing.length,
      missingPackages: missing.slice(0, 30),
      lockfiles
    };
  };

  add('system_runtime', 'Runtime information', 'Reports the actual Node.js/V8 versions, platform, architecture, kernel, CPU summary, and service configuration.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_runtime'), runtimeInfo));

  add('system_memory', 'Memory usage', 'Reports live process heap/RSS usage and total/free host memory.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_memory'), memoryInfo));

  add('system_tools', 'Developer tool availability', 'Checks which allowlisted developer binaries are actually available on PATH or in workspace node_modules.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_tools'), toolAvailability));

  add('system_processes', 'Managed process status', 'Reports foreground and background processes managed by this server; no arbitrary process listing is performed.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_processes'), processInfo));

  add('system_workspaces', 'Workspace inventory', 'Lists workspace ids visible to this client without exposing file contents.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_workspaces'), workspaceInfo));

  add('system_connectivity', 'Authorized network connectivity', 'Resolves and opens a TCP connection to configured public web targets only. No undeclared host can be supplied.', z.object({
    maxHosts: z.number().int().min(1).max(10).default(3),
    port: z.number().int().min(1).max(65535).default(443)
  }), async (args, ctx) => {
    const { maxHosts, port } = args as { maxHosts: number; port: number };
    return audited(audit(ctx, 'system_connectivity'), async () => {
      const hosts = runtime.destination.authorizedHosts.slice(0, maxHosts);
      if (hosts.length === 0) {
        return { checked: 0, hosts: [], note: 'No public web targets or MCP_WEB_ALLOWED_HOSTS are configured.' };
      }
      const checks = await Promise.all(hosts.map(async (host) => {
        try {
          const addresses = await web.resolveIps(host);
          const tcp = await web.tcpConnect(host, port);
          return { host, addresses, tcp };
        } catch (error) {
          return { host, error: errorText(error) };
        }
      }));
      return { checked: checks.length, hosts: checks };
    });
  });

  add('system_mcp_health', 'MCP health and operation counters', 'Reports the live MCP endpoint configuration, registered tool count, monitor counters, and active operation count.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_mcp_health'), healthInfo));

  add('system_dependencies', 'Dependency health', 'Compares declared package.json dependencies with installed versions and lockfiles in one authorized workspace. No network request is made.', z.object({ workspace: workspaceArg }), async (args, ctx) => {
    const { workspace } = args as { workspace: string };
    return audited(audit(ctx, 'system_dependencies'), () => dependencyInfo(workspace));
  });

  add('system_events', 'Recent lifecycle events', 'Returns the newest sanitized execution-monitor events. Tool arguments, file contents, and credentials are never included.', z.object({
    limit: z.number().int().min(1).max(100).default(30)
  }), async (args, ctx) => {
    const { limit } = args as { limit: number };
    return audited(audit(ctx, 'system_events'), () => {
      const snapshot = runtime.monitor.snapshot();
      return {
        total: snapshot.events.length,
        counters: snapshot.counters,
        events: snapshot.events.slice(-limit).reverse()
      };
    });
  });

  add('system_report', 'Combined system report', 'Combines runtime, memory, tool availability, managed processes, workspace scope, and MCP health into one read-only report.', z.object({}), async (_args, ctx) =>
    audited(audit(ctx, 'system_report'), async () => {
      const sections: Record<string, unknown> = {};
      const collectors: ReadonlyArray<readonly [string, () => unknown]> = [
        ['runtime', runtimeInfo],
        ['memory', memoryInfo],
        ['tools', toolAvailability],
        ['processes', processInfo],
        ['workspaces', workspaceInfo],
        ['mcp', healthInfo]
      ];
      await Promise.all(collectors.map(async ([name, collect]) => {
        try {
          sections[name] = await collect();
        } catch (error) {
          sections[name] = { error: errorText(error) };
        }
      }));
      return {
        generatedAt: new Date().toISOString(),
        disclaimer: 'Read-only local diagnostics; no host or credential arguments are accepted.',
        ...sections
      };
    }));

  return registered;
}
