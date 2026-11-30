import { z } from 'zod';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import {
  ExecutionMonitor,
  ExecutionTimeoutError,
  LIFECYCLE_EVENTS,
  sanitizeDetail
} from '../src/core/monitor.js';
import { ToolRegistry, inferCategory, installToolMonitoring } from '../src/core/registry.js';

interface FakeTool {
  readonly config: Record<string, unknown>;
  readonly callback: (args: unknown, context: ServerContext) => Promise<unknown> | unknown;
}

function fakeServer(): { server: McpServer; tools: Map<string, FakeTool> } {
  const tools = new Map<string, FakeTool>();
  const server = {
    registerTool(name: string, config: Record<string, unknown>, callback: FakeTool['callback']) {
      tools.set(name, { config, callback });
      return this;
    }
  } as unknown as McpServer;
  return { server, tools };
}

function context(sessionId?: string): ServerContext {
  return { sessionId } as ServerContext;
}

function descriptor(registry: ToolRegistry, name: string) {
  return registry.list().find((tool) => tool.name === name);
}

describe('ExecutionMonitor', () => {
  it('sanitizes operator detail without control characters or excessive length', () => {
    const cleaned = sanitizeDetail(`\u001b[31mline one\r\nline two\t\x07${'x'.repeat(400)}`);
    expect(cleaned).not.toContain('\u001b');
    expect(cleaned).not.toContain('[31m');
    expect(cleaned).not.toContain('\r');
    expect(cleaned).not.toContain('\n');
    expect(cleaned).not.toContain('\t');
    expect(cleaned.length).toBeLessThanOrEqual(221);
    expect(cleaned.endsWith('…')).toBe(true);
  });

  it('emits an ordered lifecycle with one operation id and a bounded snapshot', async () => {
    const monitor = new ExecutionMonitor();
    const seen: string[] = [];
    const unsubscribe = monitor.subscribe((event) => seen.push(event.type));

    const value = await monitor.run({
      tool: 'website_check',
      category: 'web',
      clientId: 'codex-cli',
      sessionId: 'session-1',
      execute: async (handle) => {
        handle.progress('fetched \u001b[31mheader\n', 42);
        return { status: 200 };
      }
    });

    expect(value).toEqual({ status: 200 });
    expect(seen).toEqual([
      LIFECYCLE_EVENTS.TOOL_INVOKED,
      LIFECYCLE_EVENTS.TOOL_RUNNING,
      LIFECYCLE_EVENTS.TOOL_PROGRESS,
      LIFECYCLE_EVENTS.TOOL_COMPLETED
    ]);

    const snapshot = monitor.snapshot();
    expect(snapshot.active).toHaveLength(0);
    expect(snapshot.recent).toHaveLength(1);
    expect(snapshot.recent[0]).toMatchObject({
      tool: 'website_check',
      category: 'web',
      clientId: 'codex-cli',
      sessionId: 'session-1',
      status: 'completed',
      detail: 'fetched header'
    });
    expect(snapshot.counters[LIFECYCLE_EVENTS.TOOL_COMPLETED]).toBe(1);
    expect(snapshot.events.every((event) => Boolean(event.id) && event.timestamp > 0)).toBe(true);

    unsubscribe();
    expect(monitor.snapshot().events).toHaveLength(4);
  });

  it('enforces the deadline and records a sanitized failure code', async () => {
    const monitor = new ExecutionMonitor();
    await expect(monitor.run({
      tool: 'slow_tool',
      category: 'diagnostics',
      clientId: 'opencode',
      timeoutMs: 1000,
      execute: () => new Promise(() => undefined)
    })).rejects.toBeInstanceOf(ExecutionTimeoutError);

    const snapshot = monitor.snapshot();
    const failure = snapshot.events.find((event) => event.type === LIFECYCLE_EVENTS.TOOL_FAILED);
    expect(failure).toMatchObject({ tool: 'slow_tool', status: 'failed', errorCode: 'tool_timeout' });
    expect(snapshot.recent[0]?.status).toBe('failed');
    expect(snapshot.active).toHaveLength(0);
  });

  it('keeps concurrent operations independent in the active snapshot', async () => {
    const monitor = new ExecutionMonitor();
    const releases: Array<() => void> = [];
    const executions = ['git_diff', 'dns_lookup'].map((tool) => monitor.run({
      tool,
      category: tool === 'git_diff' ? 'git' : 'web',
      clientId: 'codex-cli',
      execute: () => new Promise<string>((resolve) => releases.push(() => resolve(tool)))
    }));

    await new Promise<void>((resolve) => setImmediate(resolve));
    const active = monitor.snapshot().active;
    expect(active).toHaveLength(2);
    expect(new Set(active.map((operation) => operation.operationId)).size).toBe(2);
    for (const release of releases) release();
    await expect(Promise.all(executions)).resolves.toEqual(['git_diff', 'dns_lookup']);
    expect(monitor.snapshot().active).toHaveLength(0);
  });
});

describe('ToolRegistry and monitoring wrapper', () => {
  it('infers categories from canonical tool prefixes', () => {
    expect(inferCategory('security_http_assess')).toBe('security');
    expect(inferCategory('web_probe')).toBe('web');
    expect(inferCategory('git_log')).toBe('git');
    expect(inferCategory('terminal_exec')).toBe('developer');
    expect(inferCategory('system_runtime')).toBe('system');
    expect(inferCategory('unknown_tool')).toBe('diagnostics');
  });

  it('records descriptors and wraps callbacks with monitored lifecycle events', async () => {
    const { server, tools } = fakeServer();
    const registry = new ToolRegistry();
    const monitor = new ExecutionMonitor();
    installToolMonitoring(server, { registry, monitor, clientId: 'opencode', sessionId: 'client-session' });

    server.registerTool('file_metadata', {
      title: 'Inspect file metadata',
      description: 'Metadata only',
      inputSchema: z.object({ workspace: z.string(), path: z.string() }),
      _meta: { category: 'filesystem', permission: 'filesystem.read' }
    }, async () => ({ ok: true }));

    server.registerTool('build_run', {
      title: 'Build runner',
      inputSchema: z.object({ workspace: z.string() })
    }, () => ({ ok: 2 }));

    expect(registry.size).toBe(2);
    expect(registry.has('file_metadata')).toBe(true);
    expect(registry.list().map((tool) => tool.name)).toEqual(['build_run', 'file_metadata']);
    expect(descriptor(registry, 'file_metadata')).toMatchObject({
      title: 'Inspect file metadata',
      category: 'filesystem',
      permission: 'filesystem.read',
      inputFields: ['workspace', 'path']
    });
    expect(descriptor(registry, 'build_run')).toMatchObject({ category: 'developer' });

    const registrationEvents = monitor.snapshot().events.filter(
      (event) => event.type === LIFECYCLE_EVENTS.TOOL_REGISTERED
    );
    expect(registrationEvents).toHaveLength(2);

    await expect(tools.get('file_metadata')?.callback({}, context('mcp-session'))).resolves.toEqual({ ok: true });
    const operations = monitor.snapshot().recent;
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      tool: 'file_metadata',
      category: 'filesystem',
      clientId: 'opencode',
      sessionId: 'mcp-session',
      status: 'completed'
    });
  });

  it('keeps the underlying callback result and error semantics intact', async () => {
    const { server, tools } = fakeServer();
    const registry = new ToolRegistry();
    const monitor = new ExecutionMonitor();
    installToolMonitoring(server, { registry, monitor, clientId: 'codex-cli' });

    server.registerTool('failing_tool', {
      inputSchema: z.object({}),
      _meta: { category: 'diagnostics', requireConfirmation: true }
    }, () => { throw new Error('tool rejected input'); });

    expect(descriptor(registry, 'failing_tool')?.requiresConfirmation).toBe(true);
    await expect(tools.get('failing_tool')?.callback({}, context())).rejects.toThrow('tool rejected input');
    expect(monitor.snapshot().recent[0]).toMatchObject({ status: 'failed', errorCode: 'tool_error' });
  });
});
