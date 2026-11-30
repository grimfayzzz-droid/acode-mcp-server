import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { LIFECYCLE_EVENTS, type ExecutionMonitor, type ToolCategory } from './monitor.js';

export interface ToolDescriptor {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly category: ToolCategory;
  readonly permission?: string;
  readonly requiresConfirmation?: boolean;
  readonly inputFields: readonly string[];
  readonly registeredAt: number;
}

export interface RegisterToolOptions {
  readonly registry: ToolRegistry;
  readonly monitor: ExecutionMonitor;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly defaultTimeoutMs?: number;
}

type RegisterToolFn = (
  name: string,
  config: Record<string, unknown>,
  callback: (args: unknown, context: ServerContext) => unknown
) => unknown;

const CATEGORY_PREFIXES: ReadonlyArray<readonly [string, ToolCategory]> = [
  ['security_', 'security'],
  ['pentest_', 'pentest'],
  ['web_', 'web'],
  ['api_', 'web'],
  ['site_', 'web'],
  ['dns_', 'web'],
  ['tls_', 'web'],
  ['http_', 'web'],
  ['git_', 'git'],
  ['terminal_', 'developer'],
  ['npm_', 'developer'],
  ['bun_', 'developer'],
  ['node_', 'developer'],
  ['tsc_', 'developer'],
  ['build_', 'developer'],
  ['test_', 'developer'],
  ['devserver_', 'developer'],
  ['process_', 'developer'],
  ['project_', 'filesystem'],
  ['workspace_', 'filesystem'],
  ['file_', 'filesystem'],
  ['dir_', 'filesystem'],
  ['system_', 'system'],
  ['runtime_', 'system'],
  ['diag_', 'diagnostics']
];

export function inferCategory(name: string): ToolCategory {
  for (const [prefix, category] of CATEGORY_PREFIXES) {
    if (name.startsWith(prefix)) {
      return category;
    }
  }
  return 'diagnostics';
}

function readMeta(config: Record<string, unknown>): Record<string, unknown> {
  const meta = config._meta;
  return meta && typeof meta === 'object' && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : {};
}

function readInputFields(config: Record<string, unknown>): readonly string[] {
  const schema = config.inputSchema;
  if (!schema || typeof schema !== 'object') {
    return [];
  }
  // ZodObject stores its shape in `shape`; unwrap defensively across versions.
  const candidate = (schema as { shape?: unknown }).shape ?? schema;
  if (!candidate || typeof candidate !== 'object') {
    return [];
  }
  return Object.keys(candidate).slice(0, 80);
}

/**
 * The single tool registry. It records descriptors of the tools actually
 * registered on a server instance; the terminal registry view renders this
 * data rather than a hard-coded tool list.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDescriptor>();

  register(descriptor: ToolDescriptor): void {
    this.tools.set(descriptor.name, descriptor);
  }

  list(): readonly ToolDescriptor[] {
    return Array.from(this.tools.values()).sort((left, right) => left.name.localeCompare(right.name));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get size(): number {
    return this.tools.size;
  }
}

/**
 * Patches an McpServer instance so every tool registration is recorded and
 * every invocation is executed through the shared monitor. Existing tool
 * modules keep their schemas, permission checks, and audit semantics; this
 * adds operation identity, timeout, and lifecycle events uniformly.
 */
export function installToolMonitoring(server: McpServer, options: RegisterToolOptions): void {
  const { registry, monitor, clientId } = options;
  const serverWithRegister = server as unknown as { registerTool: RegisterToolFn };
  const original = serverWithRegister.registerTool.bind(server) as RegisterToolFn;

  const monitored: RegisterToolFn = (name, config, callback) => {
    const meta = readMeta(config);
    const category = (typeof meta.category === 'string'
      ? meta.category
      : inferCategory(name)) as ToolCategory;
    const permission = typeof meta.permission === 'string' ? meta.permission : undefined;
    const requireConfirmation = meta.requireConfirmation === true;

    registry.register({
      name,
      ...(typeof config.title === 'string' ? { title: config.title } : {}),
      ...(typeof config.description === 'string' ? { description: config.description } : {}),
      category,
      ...(permission ? { permission } : {}),
      ...(requireConfirmation ? { requiresConfirmation: true } : {}),
      inputFields: readInputFields(config),
      registeredAt: Date.now()
    });

    monitor.emit({
      type: LIFECYCLE_EVENTS.TOOL_REGISTERED,
      tool: name,
      category,
      clientId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      detail: name
    });

    return original(name, config, async (args: unknown, context: ServerContext) => {
      return monitor.run({
        tool: name,
        category,
        clientId,
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        ...(options.defaultTimeoutMs ? { timeoutMs: options.defaultTimeoutMs } : {}),
        execute: async () => await callback(args, context)
      });
    });
  };

  serverWithRegister.registerTool = monitored;
}
