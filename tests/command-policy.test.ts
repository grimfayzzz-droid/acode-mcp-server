import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandRunner, ProcessManager, findBinary } from '../src/core/command-runner.js';
import type { AuthenticatedClient, Permission } from '../src/types/index.js';
import { WorkspaceRegistry } from '../src/workspace/workspace-service.js';
import { createWorkspaceFixture, type TestClientSpec, type WorkspaceFixture } from './support.js';

const CLIENTS: readonly TestClientSpec[] = [
  {
    id: 'dev-client',
    token: 'dev-token-0123456789abcdef0123456789abcdef0123456789abcdef',
    permissions: ['filesystem.read', 'terminal.execute'],
    workspaces: ['alpha']
  },
  {
    id: 'read-client',
    token: 'read-token-0123456789abcdef0123456789abcdef0123456789abcdef',
    permissions: ['filesystem.read'],
    workspaces: ['alpha']
  },
  {
    id: 'beta-client',
    token: 'beta-token-0123456789abcdef0123456789abcdef0123456789abcdef',
    permissions: ['terminal.execute'],
    workspaces: ['beta']
  }
];

function client(id: string, permissions: readonly Permission[], workspaceIds: readonly string[]): AuthenticatedClient {
  return { id, permissions, workspaceIds };
}

function runnerFor(fixture: WorkspaceFixture, active: AuthenticatedClient, processes: ProcessManager): CommandRunner {
  const workspaces = new WorkspaceRegistry([
    { id: 'alpha', path: fixture.alpha },
    { id: 'beta', path: fixture.beta }
  ]);
  return new CommandRunner(workspaces, active, processes);
}

describe('CommandRunner execution policy', () => {
  let fixture: WorkspaceFixture | null = null;

  afterEach(() => {
    fixture?.cleanup();
    fixture = null;
  });

  function setup() {
    fixture = createWorkspaceFixture(CLIENTS);
    writeFileSync(join(fixture.alpha, 'probe.js'), 'console.log("workspace-probe");\n', 'utf8');
    const processes = new ProcessManager();
    const dev = client('dev-client', ['filesystem.read', 'terminal.execute'], ['alpha']);
    return { fixture: fixture!, processes, runner: runnerFor(fixture!, dev, processes) };
  }

  it('finds real allowlisted binaries without invoking a shell', async () => {
    expect(await findBinary('node')).toBeTruthy();
    expect(await findBinary('git')).toBeTruthy();
    expect(await findBinary('definitely-not-a-binary-12345')).toBeNull();
  });

  it('runs an allowlisted node entrypoint in the authorized workspace', async () => {
    const { runner, processes } = setup();
    const result = await runner.run({ workspace: 'alpha', command: 'node', args: ['probe.js'], timeoutMs: 5000 });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('workspace-probe');
    expect(result.cwd).toBe('alpha');
    expect(result.binaryPath).toContain('node');
    expect(result.truncated).toBe(false);
    expect(processes.size).toBe(0);
  });

  it('rejects disallowed commands, flags, and arguments before spawning', async () => {
    const { runner } = setup();
    const cases: ReadonlyArray<{ command: 'git' | 'npm' | 'bun' | 'node' | 'tsc' | 'vitest'; args: string[] }> = [
      { command: 'git', args: ['push', '--force'] },
      { command: 'git', args: ['status', '--upload-pack=touch /tmp/pwned'] },
      { command: 'npm', args: ['install', 'left-pad'] },
      { command: 'npm', args: ['run', 'test', '--', 'extra'] },
      { command: 'bun', args: ['add', 'left-pad'] },
      { command: 'node', args: ['-e', 'process.exit(0)'] },
      { command: 'node', args: ['../../outside/outside.txt'] },
      { command: 'tsc', args: ['--noEmit', '--outDir', '/tmp'] }
    ];

    for (const request of cases) {
      await expect(runner.run({ workspace: 'alpha', ...request })).rejects.toMatchObject({ code: 'command_policy' });
    }
  });

  it('enforces permission and workspace authorization', async () => {
    const { fixture: activeFixture } = setup();
    const processes = new ProcessManager();
    const readOnly = runnerFor(activeFixture!, client('read-client', ['filesystem.read'], ['alpha']), processes);
    const wrongWorkspace = runnerFor(
      activeFixture!,
      client('beta-client', ['terminal.execute'], ['beta']),
      processes
    );

    await expect(readOnly.run({ workspace: 'alpha', command: 'node', args: ['probe.js'] })).rejects.toMatchObject({
      code: 'permission_denied'
    });
    await expect(wrongWorkspace.run({ workspace: 'alpha', command: 'node', args: ['probe.js'] })).rejects.toMatchObject({
      code: 'workspace_forbidden'
    });
    await expect(wrongWorkspace.run({ workspace: 'missing', command: 'node', args: ['probe.js'] })).rejects.toMatchObject({
      code: 'workspace_not_found'
    });
  });

  it('terminates a command that exceeds its deadline and clears process tracking', async () => {
    const activeFixture = fixture ?? createWorkspaceFixture(CLIENTS);
    fixture = activeFixture;
    writeFileSync(join(activeFixture.alpha, 'hang.js'), 'while (true) {}\n', 'utf8');
    const processes = new ProcessManager();
    const runner = runnerFor(
      activeFixture,
      client('dev-client', ['terminal.execute'], ['alpha']),
      processes
    );

    const rejection = runner.run({ workspace: 'alpha', command: 'node', args: ['hang.js'], timeoutMs: 1000 });
    await expect(rejection).rejects.toMatchObject({ code: 'command_timeout' });
    expect(processes.size).toBe(0);
  });
});
