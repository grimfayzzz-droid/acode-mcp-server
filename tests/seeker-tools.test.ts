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
  type WorkspaceFixture
} from './support.js';

const SEEKER_TOKEN = 'seeker-token-0123456789abcdef0123456789abcdef0123456789abcdef';

function toolData(response: { body: Record<string, unknown> }): Record<string, unknown> {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  expect(result?.isError).not.toBe(true);
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return JSON.parse(text ?? '{}') as Record<string, unknown>;
}

describe('Seeker MCP tool', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let sessionId: string;

  beforeAll(async () => {
    // A client with no permissions still gets the harmless connectivity tool.
    fixture = createWorkspaceFixture([
      { id: 'seeker-client', token: SEEKER_TOKEN, permissions: [], workspaces: ['alpha'] }
    ]);
    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });

    const init = await initializeSession(running, SEEKER_TOKEN);
    sessionId = init.sessionId!;
    await sendInitialized(running, SEEKER_TOKEN, sessionId);
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, SEEKER_TOKEN, sessionId).catch(() => undefined);
      await running.shutdown('test_cleanup');
    }
    fixture?.cleanup();
  });

  it('registers the seeker tool for an unprivileged client', async () => {
    const tools = (await listTools(running, SEEKER_TOKEN, sessionId)).map((tool) => tool.name);
    expect(tools).toContain('seeker');
    expect(running.registry.list().find((tool) => tool.name === 'seeker')?.category).toBe('diagnostics');
  });

  it('echoes the message with client and session metadata', async () => {
    const response = await callTool(running, SEEKER_TOKEN, sessionId, 'seeker', { message: 'halo seeker' }, 21);
    expect(response.status).toBe(200);

    const data = toolData(response);
    expect(data.tool).toBe('seeker');
    expect(data.echo).toBe('halo seeker');
    expect(data.length).toBe('halo seeker'.length);
    expect(data.clientId).toBe('seeker-client');
    expect(data.sessionId).toBe(sessionId);
    expect(Number.isNaN(Date.parse(String(data.timestamp)))).toBe(false);

    expect(running.monitor.snapshot().recent.some(
      (operation) => operation.tool === 'seeker' && operation.status === 'completed'
    )).toBe(true);
  });

  it('defaults to ping when no message is supplied', async () => {
    const response = await callTool(running, SEEKER_TOKEN, sessionId, 'seeker', {}, 22);
    expect(response.status).toBe(200);
    expect(toolData(response).echo).toBe('ping');
  });
});
