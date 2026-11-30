import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { READ_ONLY_PERMISSIONS, type RunningMcpServer } from '../src/types/index.js';
import {
  OPENCODE_TOKEN,
  bootServer,
  createWorkspaceFixture,
  initializeSession,
  parseMcpResponse,
  sendInitialized,
  sendMcpRequest,
  type WorkspaceFixture
} from './support.js';

/**
 * Protocol-compatibility regression coverage for MCP clients (Acode, Codex,
 * OpenCode). Guards the exact capability surface and the graceful rejection
 * of protocol features this server intentionally does not implement.
 */
describe('MCP protocol compatibility surface', () => {
  let running: RunningMcpServer;
  let fixture: WorkspaceFixture;

  beforeAll(async () => {
    fixture = createWorkspaceFixture([
      {
        id: 'opencode',
        token: OPENCODE_TOKEN,
        permissions: READ_ONLY_PERMISSIONS,
        workspaces: ['default']
      }
    ]);
    running = await bootServer({
      workspaceRoots: [{ id: 'default', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });
  });

  afterAll(async () => {
    await running?.shutdown('compat_test_cleanup');
    fixture?.cleanup();
  });

  async function openSession(protocolVersion = '2025-11-25'): Promise<string> {
    const init = await initializeSession(running, OPENCODE_TOKEN, protocolVersion);
    expect(init.status).toBe(200);
    expect(init.sessionId).toBeTruthy();
    await sendInitialized(running, OPENCODE_TOKEN, init.sessionId!);
    return init.sessionId!;
  }

  it('advertises only the capabilities it actually implements', async () => {
    const init = await initializeSession(running, OPENCODE_TOKEN);
    const result = init.body.result as {
      instructions?: string;
      capabilities?: Record<string, unknown>;
      serverInfo?: { name?: string; version?: string };
    };

    expect(result.serverInfo?.name).toBe('acode-mcp-server');
    expect(Object.keys(result.capabilities ?? {}).sort()).toEqual(['logging', 'tools']);
    expect(result.capabilities).not.toHaveProperty('resources');
    expect(result.capabilities).not.toHaveProperty('prompts');
    expect(result.capabilities).not.toHaveProperty('completions');
    expect(result.instructions).toBeUndefined();
  });

  it('negotiates every supported protocol version and falls back for unknown ones', async () => {
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const init = await initializeSession(running, OPENCODE_TOKEN, version);
      expect(init.status).toBe(200);
      expect((init.body.result as { protocolVersion?: string }).protocolVersion).toBe(version);
    }

    const unknown = await initializeSession(running, OPENCODE_TOKEN, '9999-12-31');
    expect(unknown.status).toBe(200);
    expect((unknown.body.result as { protocolVersion?: string }).protocolVersion).toBe('2025-11-25');
  });

  it('rejects unimplemented client methods with -32601 without dropping the session', async () => {
    const sessionId = await openSession();
    const methods = [
      'resources/list',
      'resources/templates/list',
      'resources/read',
      'resources/subscribe',
      'prompts/list',
      'prompts/get',
      'completion/complete',
      'sampling/createMessage',
      'roots/list',
      'elicitation/create',
      'custom/unknown_method'
    ];

    let id = 100;
    for (const method of methods) {
      const response = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, id++, method, {});
      expect(response.status).toBe(200);
      expect((response.body.error as { code?: number } | undefined)?.code).toBe(-32601);
    }

    // The session must remain usable after all of those rejections.
    const ping = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, id++, 'ping');
    expect(ping.body.result).toEqual({});
  });

  it('rejects JSON-RPC batch requests cleanly (batching is not part of current MCP)', async () => {
    const response = await fetch(running.address.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENCODE_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' }
      ])
    });

    expect(response.status).toBe(400);
    const body = await parseMcpResponse(response);
    expect((body.error as { code?: number }).code).toBe(-32000);
  });

  it('lists only permission-granted tools with object input schemas', async () => {
    const sessionId = await openSession();
    const response = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, 200, 'tools/list');
    const tools = (response.body.result as { tools?: Array<Record<string, unknown>> }).tools ?? [];
    const names = tools.map((tool) => tool.name as string);

    expect(names).toEqual(
      expect.arrayContaining([
        'workspace_list',
        'workspace_list_files',
        'workspace_read_file',
        'workspace_search',
        'project_inspect'
      ])
    );
    expect(names).not.toContain('workspace_write_file');
    expect(names).not.toContain('git_status');

    for (const tool of tools) {
      expect(typeof tool.description).toBe('string');
      expect((tool.inputSchema as { type?: string }).type).toBe('object');
    }
  });

  it('accepts _meta.progressToken even though it emits no progress notifications', async () => {
    const sessionId = await openSession();
    const response = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, 300, 'tools/call', {
      name: 'workspace_list',
      arguments: {},
      _meta: { progressToken: 'compat-progress-1' }
    });

    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect((response.body.result as { isError?: boolean }).isError).not.toBe(true);
  });

  it('accepts logging/setLevel and surfaces invalid levels as errors', async () => {
    const sessionId = await openSession();

    const valid = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, 400, 'logging/setLevel', {
      level: 'debug'
    });
    expect(valid.body.error).toBeUndefined();

    const restore = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, 401, 'logging/setLevel', {
      level: 'info'
    });
    expect(restore.body.error).toBeUndefined();

    const invalid = await sendMcpRequest(running, OPENCODE_TOKEN, sessionId, 402, 'logging/setLevel', {
      level: 'banana'
    });
    expect(invalid.body.error).toBeDefined();
  });
});
