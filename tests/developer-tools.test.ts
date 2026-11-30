import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Permission, RunningMcpServer } from '../src/types/index.js';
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

const DEV_TOKEN = 'devtools-token-0123456789abcdef0123456789abcdef0123456789';
const READONLY_TOKEN = 'devtools-read-token-fedcba9876543210fedcba9876543210fedcba98765';
const SECRET_VALUE = 'do-not-expose-this-value';

const DEV_PERMISSIONS: readonly Permission[] = [
  'filesystem.read',
  'filesystem.search',
  'filesystem.write',
  'project.inspect',
  'terminal.execute',
  'git.read',
  'git.write',
  'system.inspect'
];

const READONLY_PERMISSIONS: readonly Permission[] = ['filesystem.read', 'filesystem.search'];

interface ToolOutcome {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
}

function outcome(response: { body: Record<string, unknown> }): ToolOutcome {
  const result = response.body.result as
    | { content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text;
  expect(text).toBeTypeOf('string');
  return { isError: result?.isError === true, data: JSON.parse(text ?? '{}') as Record<string, unknown> };
}

describe('Developer MCP tools', () => {
  let fixture: WorkspaceFixture;
  let running: RunningMcpServer;
  let devSession: string;
  let readonlySession: string;

  beforeAll(async () => {
    const clients: readonly TestClientSpec[] = [
      { id: 'dev-tools', token: DEV_TOKEN, permissions: DEV_PERMISSIONS, workspaces: ['alpha'] },
      { id: 'dev-readonly', token: READONLY_TOKEN, permissions: READONLY_PERMISSIONS, workspaces: ['alpha'] }
    ];
    fixture = createWorkspaceFixture(clients);
    writeFileSync(
      join(fixture.alpha, 'package.json'),
      JSON.stringify({
        name: 'developer-fixture',
        version: '1.2.3',
        type: 'module',
        scripts: { test: 'node probe.js', build: 'node probe.js' },
        dependencies: { zod: '4.6.7' },
        devDependencies: { typescript: '6.0.3' }
      }),
      'utf8'
    );
    writeFileSync(join(fixture.alpha, '.env'), `API_SECRET=${SECRET_VALUE}\n`, 'utf8');
    writeFileSync(join(fixture.alpha, 'probe.js'), 'console.log("developer-probe");\n', 'utf8');

    running = await bootServer({
      workspaceRoots: [{ id: 'alpha', path: fixture.alpha }],
      clientsFile: fixture.clientsFile
    });

    const devInit = await initializeSession(running, DEV_TOKEN);
    devSession = devInit.sessionId!;
    await sendInitialized(running, DEV_TOKEN, devSession);

    const readonlyInit = await initializeSession(running, READONLY_TOKEN);
    readonlySession = readonlyInit.sessionId!;
    await sendInitialized(running, READONLY_TOKEN, readonlySession);
  });

  afterAll(async () => {
    if (running) {
      await deleteSession(running, DEV_TOKEN, devSession).catch(() => undefined);
      await deleteSession(running, READONLY_TOKEN, readonlySession).catch(() => undefined);
      await running.shutdown('test_cleanup');
    }
    fixture?.cleanup();
  });

  it('registers developer tools only for the permissions held by the client', async () => {
    const devTools = (await listTools(running, DEV_TOKEN, devSession)).map((tool) => tool.name);
    for (const name of [
      'file_metadata',
      'dir_inspect',
      'file_create',
      'file_delete',
      'project_structure',
      'project_package',
      'project_dependencies',
      'project_tsconfig',
      'project_env_validate',
      'project_imports',
      'project_build_config',
      'project_health',
      'terminal_exec',
      'npm_run',
      'bun_run',
      'tsc_run',
      'test_run',
      'build_run',
      'devserver_start',
      'devserver_status',
      'devserver_stop',
      'process_status',
      'node_runtime',
      'git_diff',
      'git_log',
      'git_branches',
      'git_diagnostics',
      'git_commit',
      'git_pull',
      'git_push'
    ]) {
      expect(devTools).toContain(name);
    }

    const readonlyTools = (await listTools(running, READONLY_TOKEN, readonlySession)).map((tool) => tool.name);
    expect(readonlyTools).toContain('file_metadata');
    expect(readonlyTools).toContain('dir_inspect');
    expect(readonlyTools).not.toContain('file_create');
    expect(readonlyTools).not.toContain('project_package');
    expect(readonlyTools).not.toContain('terminal_exec');
    expect(readonlyTools).not.toContain('git_diff');
  });

  it('reads real metadata and project facts without leaking .env values', async () => {
    const metadata = outcome(await callTool(running, DEV_TOKEN, devSession, 'file_metadata', {
      workspace: 'alpha',
      path: 'README.md'
    }));
    expect(metadata.isError).toBe(false);
    expect(metadata.data).toMatchObject({ type: 'file', sizeBytes: 24 });

    const directory = outcome(await callTool(running, DEV_TOKEN, devSession, 'dir_inspect', {
      workspace: 'alpha',
      path: ''
    }));
    expect(directory.isError).toBe(false);
    expect(Number(directory.data.files)).toBeGreaterThan(0);

    const pkg = outcome(await callTool(running, DEV_TOKEN, devSession, 'project_package', { workspace: 'alpha' }));
    expect(pkg.data).toMatchObject({ name: 'developer-fixture', version: '1.2.3' });
    expect(pkg.data.scripts).toMatchObject({ test: 'node probe.js' });

    const env = outcome(await callTool(running, DEV_TOKEN, devSession, 'project_env_validate', { workspace: 'alpha' }));
    expect(env.isError).toBe(false);
    expect(JSON.stringify(env.data)).not.toContain(SECRET_VALUE);

    const health = outcome(await callTool(running, DEV_TOKEN, devSession, 'project_health', { workspace: 'alpha' }));
    expect(health.isError).toBe(false);
    expect(health.data).toMatchObject({ hasPackage: true, name: 'alpha' });
  });

  it('creates, inspects, and deletes a file only with explicit confirmation', async () => {
    const created = outcome(await callTool(running, DEV_TOKEN, devSession, 'file_create', {
      workspace: 'alpha',
      path: 'generated.txt',
      content: 'generated-by-tool\n'
    }));
    expect(created.isError).toBe(false);

    const unconfirmed = await callTool(running, DEV_TOKEN, devSession, 'file_delete', {
      workspace: 'alpha',
      path: 'generated.txt'
    });
    const unconfirmedResult = unconfirmed.body.result as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined;
    expect(unconfirmedResult?.isError).toBe(true);
    expect(unconfirmedResult?.content?.[0]?.text).toContain('confirm');

    const traversal = outcome(await callTool(running, DEV_TOKEN, devSession, 'file_metadata', {
      workspace: 'alpha',
      path: '../outside/outside.txt'
    }));
    expect(traversal.isError).toBe(true);
    expect(traversal.data.error).toBe('path_escape');

    const deleted = outcome(await callTool(running, DEV_TOKEN, devSession, 'file_delete', {
      workspace: 'alpha',
      path: 'generated.txt',
      confirm: true
    }));
    expect(deleted.isError).toBe(false);
    expect(deleted.data).toMatchObject({ workspace: 'alpha', path: 'generated.txt', deleted: true });

    const after = outcome(await callTool(running, DEV_TOKEN, devSession, 'file_metadata', {
      workspace: 'alpha',
      path: 'generated.txt'
    }));
    expect(after.isError).toBe(true);
    expect(after.data.error).toBe('path_not_found');
  });

  it('executes an allowlisted command and exposes only managed process state', async () => {
    const executed = outcome(await callTool(running, DEV_TOKEN, devSession, 'terminal_exec', {
      workspace: 'alpha',
      command: 'node',
      args: ['probe.js']
    }));
    expect(executed.isError).toBe(false);
    expect(executed.data).toMatchObject({ exitCode: 0, workspace: 'alpha' });
    expect(String(executed.data.stdout)).toContain('developer-probe');

    const status = outcome(await callTool(running, DEV_TOKEN, devSession, 'process_status', {}));
    expect(status.data).toMatchObject({ activeCommands: 0 });

    const servers = outcome(await callTool(running, DEV_TOKEN, devSession, 'devserver_status', {}));
    expect(servers.data.processes).toEqual([]);
  });

  it('reports git repository state with real git commands', async () => {
    const diagnostics = outcome(await callTool(running, DEV_TOKEN, devSession, 'git_diagnostics', {
      workspace: 'alpha'
    }));
    expect(diagnostics.isError).toBe(false);
    expect(diagnostics.data.repository).toBe(false);
  });
});
