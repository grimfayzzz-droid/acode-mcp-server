import { afterEach, describe, expect, it } from 'vitest';
import { ClientRegistry } from '../src/auth/client-registry.js';
import { hashToken } from '../src/auth/tokens.js';
import { READ_ONLY_PERMISSIONS, type ClientDefinition, type RunningMcpServer } from '../src/types/index.js';
import {
  CODEX_TOKEN,
  OPENCODE_TOKEN,
  bootServer,
  callTool,
  createWorkspaceFixture,
  deleteSession,
  getHealth,
  initializeSession,
  listTools,
  sendInitialized,
  sendMcpRequest,
  type TestClientSpec,
  type WorkspaceFixture
} from './support.js';

const REVOKED_TOKEN = 'revoked-token-00112233445566778899aabbccddeeff0011223344556677';

const CLIENTS: readonly TestClientSpec[] = [
  {
    id: 'codex',
    name: 'Codex CLI',
    token: CODEX_TOKEN,
    permissions: READ_ONLY_PERMISSIONS,
    workspaces: ['alpha']
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    token: OPENCODE_TOKEN,
    permissions: [...READ_ONLY_PERMISSIONS, 'filesystem.write', 'git.read'],
    workspaces: ['alpha', 'beta']
  },
  {
    id: 'revoked-client',
    token: REVOKED_TOKEN,
    permissions: READ_ONLY_PERMISSIONS,
    workspaces: ['alpha'],
    revoked: true
  }
];

describe('Hybrid multi-client authentication, sessions, permissions, and audit', () => {
  let running: RunningMcpServer | null = null;
  let fixture: WorkspaceFixture | null = null;

  afterEach(async () => {
    if (running) {
      await running.shutdown('test_cleanup');
      running = null;
    }
    if (fixture) {
      fixture.cleanup();
      fixture = null;
    }
  });

  async function boot(sessionTtlMs?: number, logLines?: string[]): Promise<RunningMcpServer> {
    fixture = createWorkspaceFixture(CLIENTS);
    running = await bootServer({
      workspaceRoots: [
        { id: 'alpha', path: fixture.alpha },
        { id: 'beta', path: fixture.beta }
      ],
      clientsFile: fixture.clientsFile,
      ...(sessionTtlMs ? { sessionTtlMs } : {}),
      ...(logLines ? { logLines } : {})
    });
    return running;
  }

  it('resolves independent client identities and rejects revoked tokens', async () => {
    const server = await boot();

    const codex = await initializeSession(server, CODEX_TOKEN, '2025-11-25', 'codex');
    const opencode = await initializeSession(server, OPENCODE_TOKEN, '2025-11-25', 'opencode');
    expect(codex.status).toBe(200);
    expect(opencode.status).toBe(200);
    expect(codex.sessionId).toBeTruthy();
    expect(opencode.sessionId).toBeTruthy();
    expect(codex.sessionId).not.toBe(opencode.sessionId);

    const revoked = await initializeSession(server, REVOKED_TOKEN);
    expect(revoked.status).toBe(401);

    const invalid = await initializeSession(server, 'not-a-valid-token-000000000000000000000000000000000000');
    expect(invalid.status).toBe(401);
  });

  it('supports registry-level revocation, rotation, and identity resolution', () => {
    const definitions: readonly ClientDefinition[] = [
      {
        id: 'client-a',
        tokenHash: hashToken(CODEX_TOKEN),
        permissions: READ_ONLY_PERMISSIONS,
        workspaceIds: ['alpha'],
        revoked: false
      }
    ];
    const registry = new ClientRegistry(definitions);

    expect(registry.authenticate(CODEX_TOKEN)?.id).toBe('client-a');
    expect(registry.authenticate(OPENCODE_TOKEN)).toBeUndefined();

    expect(registry.revokeClient('client-a')).toBe(true);
    expect(registry.authenticate(CODEX_TOKEN)).toBeUndefined();

    expect(registry.rotateTokenHash('client-a', hashToken(OPENCODE_TOKEN))).toBe(true);
    expect(registry.authenticate(CODEX_TOKEN)).toBeUndefined();
    expect(registry.authenticate(OPENCODE_TOKEN)?.id).toBe('client-a');
  });

  it('negotiates a supported protocol version and exposes permission-appropriate tools', async () => {
    const server = await boot();

    const codex = await initializeSession(server, CODEX_TOKEN, '2025-06-18', 'codex');
    expect(codex.status).toBe(200);
    const initializeResult = codex.body.result as { protocolVersion?: string };
    expect(initializeResult.protocolVersion).toBe('2025-06-18');
    await sendInitialized(server, CODEX_TOKEN, codex.sessionId!);

    const opencode = await initializeSession(server, OPENCODE_TOKEN, '2025-11-25', 'opencode');
    await sendInitialized(server, OPENCODE_TOKEN, opencode.sessionId!);

    const codexTools = (await listTools(server, CODEX_TOKEN, codex.sessionId!)).map((tool) => tool.name);
    const opencodeTools = (await listTools(server, OPENCODE_TOKEN, opencode.sessionId!)).map((tool) => tool.name);

    expect(codexTools).toEqual(expect.arrayContaining([
      'workspace_list',
      'workspace_list_files',
      'workspace_read_file',
      'workspace_search',
      'project_inspect'
    ]));
    expect(codexTools).not.toContain('workspace_write_file');
    expect(codexTools).not.toContain('git_status');

    expect(opencodeTools).toEqual(expect.arrayContaining([
      'workspace_read_file',
      'workspace_write_file',
      'git_status'
    ]));

    const deniedWrite = await callTool(server, CODEX_TOKEN, codex.sessionId!, 'workspace_write_file', {
      workspace: 'alpha',
      path: 'denied.txt',
      content: 'must not be written'
    });
    const deniedJson = deniedWrite.body as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    expect(deniedJson.error !== undefined || deniedJson.result?.isError === true).toBe(true);

    const written = await callTool(server, OPENCODE_TOKEN, opencode.sessionId!, 'workspace_write_file', {
      workspace: 'alpha',
      path: 'shared.txt',
      content: 'written by opencode'
    });
    expect(written.status).toBe(200);
    expect((written.body.result as { isError?: boolean }).isError).not.toBe(true);

    const readByCodex = await callTool(server, CODEX_TOKEN, codex.sessionId!, 'workspace_read_file', {
      workspace: 'alpha',
      path: 'shared.txt'
    });
    const readResult = readByCodex.body.result as { content?: Array<{ text?: string }> };
    const parsed = JSON.parse(readResult.content?.[0]?.text ?? '{}') as { content?: string };
    expect(parsed.content).toBe('written by opencode');
  });

  it('enforces workspace authorization independently from client authentication', async () => {
    const server = await boot();

    const codex = await initializeSession(server, CODEX_TOKEN);
    const opencode = await initializeSession(server, OPENCODE_TOKEN);
    await sendInitialized(server, CODEX_TOKEN, codex.sessionId!);
    await sendInitialized(server, OPENCODE_TOKEN, opencode.sessionId!);

    const opencodeRead = await callTool(server, OPENCODE_TOKEN, opencode.sessionId!, 'workspace_read_file', {
      workspace: 'beta',
      path: 'secret.txt'
    });
    expect(opencodeRead.status).toBe(200);
    expect((opencodeRead.body.result as { isError?: boolean }).isError).not.toBe(true);

    const codexRead = await callTool(server, CODEX_TOKEN, codex.sessionId!, 'workspace_read_file', {
      workspace: 'beta',
      path: 'secret.txt'
    });
    const codexResult = codexRead.body.result as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(codexResult.isError).toBe(true);
    expect(codexResult.content?.[0]?.text).toContain('workspace_forbidden');
  });

  it('isolates concurrent sessions and prevents cross-client session use', async () => {
    const server = await boot();

    const codex = await initializeSession(server, CODEX_TOKEN);
    const opencode = await initializeSession(server, OPENCODE_TOKEN);
    const codexSecond = await initializeSession(server, CODEX_TOKEN);

    expect((await getHealth(server)).activeSessions).toBe(3);

    const pingCodex = await sendMcpRequest(server, CODEX_TOKEN, codex.sessionId!, 2, 'ping');
    const pingOpencode = await sendMcpRequest(server, OPENCODE_TOKEN, opencode.sessionId!, 3, 'ping');
    const pingCodexSecond = await sendMcpRequest(server, CODEX_TOKEN, codexSecond.sessionId!, 4, 'ping');
    expect(pingCodex.body.result).toEqual({});
    expect(pingOpencode.body.result).toEqual({});
    expect(pingCodexSecond.body.result).toEqual({});
    expect(pingCodex.body.id).toBe(2);
    expect(pingOpencode.body.id).toBe(3);

    const crossClient = await sendMcpRequest(server, OPENCODE_TOKEN, codex.sessionId!, 5, 'ping');
    expect(crossClient.status).toBe(404);
    const crossDelete = await deleteSession(server, OPENCODE_TOKEN, codex.sessionId!);
    expect(crossDelete).toBe(404);

    const stillValid = await sendMcpRequest(server, CODEX_TOKEN, codex.sessionId!, 6, 'ping');
    expect(stillValid.status).toBe(200);

    const deleted = await deleteSession(server, OPENCODE_TOKEN, opencode.sessionId!);
    expect([200, 204]).toContain(deleted);
    const afterDelete = await sendMcpRequest(server, OPENCODE_TOKEN, opencode.sessionId!, 7, 'ping');
    expect(afterDelete.status).toBe(404);
    expect((await getHealth(server)).activeSessions).toBe(2);
  });

  it('expires idle sessions and removes them from the active session count', async () => {
    const server = await boot(1000);
    const codex = await initializeSession(server, CODEX_TOKEN);
    expect((await getHealth(server)).activeSessions).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1150));

    const expired = await sendMcpRequest(server, CODEX_TOKEN, codex.sessionId!, 2, 'ping');
    expect(expired.status).toBe(404);

    let activeSessions = 1;
    for (let attempt = 0; attempt < 20 && activeSessions !== 0; attempt += 1) {
      activeSessions = (await getHealth(server)).activeSessions as number;
      if (activeSessions !== 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(activeSessions).toBe(0);
  });

  it('writes a structured audit trail without bearer tokens or token hashes', async () => {
    const logLines: string[] = [];
    const server = await boot(undefined, logLines);

    const codex = await initializeSession(server, CODEX_TOKEN);
    await sendInitialized(server, CODEX_TOKEN, codex.sessionId!);
    await listTools(server, CODEX_TOKEN, codex.sessionId!);

    const read = await callTool(server, CODEX_TOKEN, codex.sessionId!, 'workspace_read_file', {
      workspace: 'alpha',
      path: 'README.md'
    });
    expect(read.status).toBe(200);

    const denied = await callTool(server, CODEX_TOKEN, codex.sessionId!, 'workspace_read_file', {
      workspace: 'beta',
      path: 'secret.txt'
    });
    expect((denied.body.result as { isError?: boolean }).isError).toBe(true);

    const combinedLogs = logLines.join('\n');
    expect(combinedLogs).not.toContain(CODEX_TOKEN);
    expect(combinedLogs).not.toContain(OPENCODE_TOKEN);
    expect(combinedLogs).not.toContain(hashToken(CODEX_TOKEN));
    expect(combinedLogs).not.toContain(hashToken(OPENCODE_TOKEN));

    const auditEvents = logLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => entry !== null && entry.audit === true);

    const successfulRead = auditEvents.find(
      (event) => event.operation === 'workspace_read_file' && event.result === 'success'
    );
    expect(successfulRead).toBeDefined();
    expect(successfulRead?.clientId).toBe('codex');
    expect(successfulRead?.sessionId).toBe(codex.sessionId);
    expect(successfulRead?.workspace).toBe('alpha');
    expect(typeof successfulRead?.timestamp).toBe('string');
    expect(typeof successfulRead?.durationMs).toBe('number');

    const deniedRead = auditEvents.find(
      (event) => event.operation === 'workspace_read_file' && event.result === 'denied'
    );
    expect(deniedRead).toBeDefined();
    expect(deniedRead?.errorCode).toBe('workspace_forbidden');
  });
});
