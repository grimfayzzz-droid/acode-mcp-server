import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { AuthenticatedClient } from '../types/index.js';
import { WorkspaceError, WorkspaceRegistry } from '../workspace/workspace-service.js';
import { findBinary } from './command-runner.js';

interface BackgroundProcess {
  readonly id: string;
  readonly clientId: string;
  readonly workspace: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly startedAt: number;
  child: ChildProcess;
  status: 'running' | 'exited' | 'stopped';
  exitCode?: number;
  output: string;
}

export interface BackgroundSummary {
  readonly id: string;
  readonly clientId: string;
  readonly workspace: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly status: 'running' | 'exited' | 'stopped';
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode?: number;
  readonly outputTail: string;
}

const MAX_OUTPUT = 64 * 1024;
const SAFE_SCRIPT = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Explicitly managed background processes for development servers. Every
 * launch has an id, owner, bounded output buffer, and an explicit stop path.
 */
export class BackgroundProcessManager {
  private readonly processes = new Map<string, BackgroundProcess>();

  constructor(
    private readonly workspaces: WorkspaceRegistry,
    private readonly client: AuthenticatedClient
  ) {}

  async start(workspaceId: string, command: 'npm' | 'bun', script: string): Promise<BackgroundSummary> {
    if (!this.client.permissions.includes('terminal.execute')) {
      throw new WorkspaceError('permission_denied', 'Missing required permission: terminal.execute');
    }
    if (!SAFE_SCRIPT.test(script)) {
      throw new WorkspaceError('command_policy', 'Script name is not allowed');
    }
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError('workspace_not_found', 'Workspace not found');
    if (this.client.workspaceIds.length > 0 && !this.client.workspaceIds.includes(workspace.id)) {
      throw new WorkspaceError('workspace_forbidden', 'Client is not authorized for this workspace');
    }
    if (this.processes.size >= 8) {
      throw new WorkspaceError('process_limit', 'Background process limit reached (8); stop one first');
    }

    const binary = await findBinary(command, workspace.rootPath);
    if (!binary) {
      throw new WorkspaceError('binary_unavailable', `${command} is not available on PATH or in workspace node_modules/.bin`);
    }

    const id = randomUUID();
    const child = spawn(binary, ['run', script], {
      cwd: workspace.rootPath,
      shell: false,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const entry: BackgroundProcess = {
      id,
      clientId: this.client.id,
      workspace: workspace.id,
      command,
      args: ['run', script],
      startedAt: Date.now(),
      child,
      status: 'running',
      output: ''
    };
    this.processes.set(id, entry);

    const collect = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      if (entry.output.length + text.length <= MAX_OUTPUT) entry.output += text;
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('exit', (code) => {
      if (entry.status === 'running') {
        entry.status = 'exited';
        entry.exitCode = code ?? -1;
      }
    });
    child.once('error', () => {
      entry.status = 'exited';
      entry.exitCode = -1;
    });

    return this.summary(entry);
  }

  list(): readonly BackgroundSummary[] {
    return Array.from(this.processes.values())
      .filter((entry) => entry.clientId === this.client.id)
      .map((entry) => this.summary(entry));
  }

  status(id: string): BackgroundSummary {
    const entry = this.owned(id);
    return this.summary(entry);
  }

  stop(id: string): BackgroundSummary {
    const entry = this.owned(id);
    if (entry.status === 'running') {
      entry.status = 'stopped';
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
    }
    return this.summary(entry);
  }

  stopAll(): number {
    let count = 0;
    for (const entry of this.processes.values()) {
      if (entry.status === 'running') {
        this.stop(entry.id);
        count += 1;
      }
    }
    return count;
  }

  private owned(id: string): BackgroundProcess {
    const entry = this.processes.get(id);
    if (!entry || entry.clientId !== this.client.id) {
      throw new WorkspaceError('process_not_found', 'Background process not found');
    }
    return entry;
  }

  private summary(entry: BackgroundProcess): BackgroundSummary {
    return {
      id: entry.id,
      clientId: entry.clientId,
      workspace: entry.workspace,
      command: entry.command,
      args: entry.args,
      status: entry.status,
      startedAt: entry.startedAt,
      ...(entry.status === 'running' ? {} : { endedAt: Date.now(), exitCode: entry.exitCode }),
      outputTail: entry.output.slice(-4096)
    };
  }
}

/** Registry of all background managers so shutdown can stop every child. */
export class BackgroundProcessRegistry {
  private readonly managers = new Set<BackgroundProcessManager>();

  create(workspaces: WorkspaceRegistry, client: AuthenticatedClient): BackgroundProcessManager {
    const manager = new BackgroundProcessManager(workspaces, client);
    this.managers.add(manager);
    return manager;
  }

  stopAll(): number {
    let count = 0;
    for (const manager of this.managers) {
      count += manager.stopAll();
    }
    return count;
  }
}

export function resolveWorkspacePath(root: string, relative: string): string {
  return resolve(root, relative);
}
