import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningMcpServer } from '../src/types/index.js';
import {
  bootServer,
  callTool,
  createWorkspaceFixture,
  deleteSession,
  initializeSession,
  listTools,
  sendInitialized,
  type TestClientSpec,
  type WorkspaceFixture
} from './support.js';

const SECURITY_TOKEN = 'security-assess-token-0123456789abcdef0123456789abcdef01234567';
const SYSTEM_TOKEN = 'system-inspect-token-fedcba9876543210fedcba9876543210fedcba98';
const PLAIN_TOKEN = 'secsys-plain-token-aaaabbbbccccddddeeeeffff000011112222333344445555';

const SECURITY_TOOLS = [
  'security_http_assess',
  'security_headers_inspect',
  'security_web_config',
  'security_exposed_config',
  'security_sensitive_files',
  'security_cookies_inspect',
  'security_cors_inspect',
  'security_endpoints_assess',
  'security_findings_report',
  'security_tls_check',
  'security_dns_inspect',
  'security_dependencies_check'
] as const;

const SYSTEM_TOOLS = [
  'system_runtime',
  'system_memory',
  'system_tools',
  'system_processes',
  'system_workspaces',
  'system_connectivity',
  'system_mcp_health',
  'system_dependencies',
  'system_events',
  'system_report'
] as const;

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> {
  const result = response.body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return JSON.parse(text ?? '{}') as Record<string, unknown>;
}

describe('Security and system MCP tools', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let securitySession: string;
  let systemSession: string;
  let plainSession: string;

  beforeAll(async () => {
    const clients: readonly TestClientSpec[] = [
      { id: 'security-client', token: SECURITY_TOKEN, permissions: ['filesystem.read', 'security.assess'], workspaces: ['alpha'] },
      { id: 'system-client', token: SYSTEM_TOKEN, permissions: ['filesystem.read', 'system.inspect'], workspaces: ['alpha'] },
      { id: 'secsys-plain', token: PLAIN_TOKEN, permissions: ['filesystem.read'], workspaces: ['alpha'] }
    ];
    fixture = createWorkspaceFixture(clients);
    writeFileSync(
      join(fixture.alpha, 'package.json'),
      JSON.stringify({ name: 'secsys-fixture', version: '1.0.0', dependencies: {} }),
      'utf8'
    );

    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });

    const securityInit = await initializeSession(running, SECURITY_TOKEN);
    securitySession = securityInit.sessionId!;
    await sendInitialized(running, SECURITY_TOKEN, securitySession);

    const systemInit = await initializeSession(running, SYSTEM_TOKEN);
    systemSession = systemInit.sessionId!;
    await sendInitialized(running, SYSTEM_TOKEN, systemSession);

    const plainInit = await initializeSession(running, PLAIN_TOKEN);
    plainSession = plainInit.sessionId!;
    await sendInitialized(running, PLAIN_TOKEN, plainSession);
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, SECURITY_TOKEN, securitySession).catch(() => undefined);
      await deleteSession(running, SYSTEM_TOKEN, systemSession).catch(() => undefined);
      await deleteSession(running, PLAIN_TOKEN, plainSession).catch(() => undefined);
      await running.shutdown('test_cleanup');
    }
    fixture?.cleanup();
  });

  it('registers the 12 security and 10 system tools only with matching permissions', async () => {
    const securityNames = (await listTools(running, SECURITY_TOKEN, securitySession)).map((tool) => tool.name);
    for (const name of SECURITY_TOOLS) expect(securityNames).toContain(name);
    expect(securityNames.some((name) => (SYSTEM_TOOLS as readonly string[]).includes(name))).toBe(false);

    const systemNames = (await listTools(running, SYSTEM_TOKEN, systemSession)).map((tool) => tool.name);
    for (const name of SYSTEM_TOOLS) expect(systemNames).toContain(name);
    expect(systemNames.some((name) => (SECURITY_TOOLS as readonly string[]).includes(name))).toBe(false);

    const plainNames = (await listTools(running, PLAIN_TOKEN, plainSession)).map((tool) => tool.name);
    expect(plainNames.some((name) => [...SECURITY_TOOLS, ...SYSTEM_TOOLS].includes(name))).toBe(false);
  });

  it('denies undeclared security assessment destinations', async () => {
    const payload = toolData(await callTool(running, SECURITY_TOKEN, securitySession, 'security_http_assess', {
      url: 'https://evil.example/'
    }));
    expect(payload.error).toBe('host_not_allowed');
  });

  it('performs a dependency check without network access when no versions are installed', async () => {
    const payload = toolData(await callTool(running, SECURITY_TOKEN, securitySession, 'security_dependencies_check', {
      workspace: 'alpha'
    }));
    expect(payload.checked).toBe(0);
    expect(payload.target).toBe('alpha');
    expect(Array.isArray(payload.findings)).toBe(true);
  });

  it('reports live runtime, memory, and tool availability', async () => {
    const runtime = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_runtime', {}));
    expect(runtime.node).toBe(process.version);
    expect(runtime.pid).toBe(process.pid);
    expect(runtime.service).toMatchObject({ name: 'acode-mcp-server', environment: 'test' });

    const memory = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_memory', {}));
    const processMemory = memory.process as Record<string, number>;
    expect(processMemory.rssBytes).toBeGreaterThan(0);
    expect((memory.host as Record<string, number>).totalBytes).toBeGreaterThan(0);

    const tools = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_tools', {}));
    expect(tools.available).toContain('node');
    expect(Object.keys(tools.allowlistedBinaries as Record<string, unknown>).sort()).toEqual([
      'bun', 'git', 'node', 'npm', 'tsc', 'vitest'
    ]);
  });

  it('reports only authorized workspaces and server-managed processes', async () => {
    const workspaces = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_workspaces', {}));
    expect(workspaces).toMatchObject({ scope: ['alpha'], totalConfigured: 1 });
    expect((workspaces.authorized as Array<{ id: string }>).map((workspace) => workspace.id)).toEqual(['alpha']);

    const processes = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_processes', {}));
    expect((processes.foregroundCommands as Record<string, unknown>).active).toBe(0);
    expect(processes.backgroundProcesses).toEqual([]);
  });

  it('reports monitor counters from real tool executions', async () => {
    const events = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_events', { limit: 5 }));
    expect(events.total).toBeGreaterThan(0);
    const counters = events.counters as Record<string, number>;
    expect(counters.TOOL_COMPLETED).toBeGreaterThan(0);
    expect((events.events as unknown[]).length).toBeLessThanOrEqual(5);

    const health = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_mcp_health', {}));
    expect(health).toMatchObject({ status: 'ok', transport: 'streamable-http-and-stdio', registeredTools: running.registry.size });
    expect((health.counters as Record<string, number>).TOOL_COMPLETED).toBeGreaterThan(0);
  });

  it('checks only configured public hosts in system_connectivity', async () => {
    const connectivity = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_connectivity', {
      maxHosts: 3,
      port: 443
    }));
    expect(connectivity).toMatchObject({ checked: 0, hosts: [] });
    expect(connectivity.note).toContain('No public web targets');
  });

  it('compiles a combined read-only report', async () => {
    const report = toolData(await callTool(running, SYSTEM_TOKEN, systemSession, 'system_report', {}));
    expect(report).toHaveProperty('runtime');
    expect(report).toHaveProperty('memory');
    expect(report).toHaveProperty('tools');
    expect(report).toHaveProperty('processes');
    expect(report).toHaveProperty('workspaces');
    expect(report).toHaveProperty('mcp');
    expect(String(report.disclaimer)).toContain('Read-only');
  });
});
